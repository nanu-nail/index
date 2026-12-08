const NOTIFICATION_WINDOW_MS = 24 * 60 * 60 * 1000
const SENT_PREFIX = 'sent:'

function doGet () {
  return ContentService.createTextOutput('NANU NAIL booking notification: html-email-v2')
}

function doPost (event) {
  try {
    const request = JSON.parse(event.postData.contents)
    if (typeof request.bookingId !== 'string' || !/^[a-zA-Z0-9]{20}$/.test(request.bookingId) ||
        typeof request.idToken !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(request.idToken)) {
      return notificationResult('invalid_request')
    }

    const properties = PropertiesService.getScriptProperties()
    const projectId = properties.getProperty('FIREBASE_PROJECT_ID')
    const recipient = properties.getProperty('BOOKING_NOTIFICATION_EMAIL')
    if (!projectId || !recipient) throw new Error('Missing notification configuration')

    // Firestore authenticates the customer's token and applies the existing booking read rules.
    const url = 'https://firestore.googleapis.com/v1/projects/' + encodeURIComponent(projectId) +
      '/databases/(default)/documents/bookings/' + request.bookingId
    const response = UrlFetchApp.fetch(url, {
      headers: { Authorization: 'Bearer ' + request.idToken },
      muteHttpExceptions: true
    })
    const statusCode = response.getResponseCode()
    if ([401, 403, 404].includes(statusCode)) return notificationResult('booking_unavailable')
    if (statusCode !== 200) throw new Error('Firestore request failed')

    const booking = JSON.parse(response.getContentText())
    // Read the UID only after Firestore has accepted and verified the token.
    const claimsPayload = request.idToken.split('.')[1]
    const paddedPayload = claimsPayload.padEnd(Math.ceil(claimsPayload.length / 4) * 4, '=')
    const claims = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(paddedPayload)).getDataAsString('UTF-8'))
    const expiresAt = Date.parse(booking.createTime) + NOTIFICATION_WINDOW_MS
    const fields = booking.fields
    if (fields?.userId?.stringValue !== claims.sub) return notificationResult('booking_unavailable')
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() ||
        fields?.status?.stringValue !== 'pending') {
      return notificationResult('booking_ineligible')
    }

    const lock = LockService.getScriptLock()
    lock.waitLock(10000)
    try {
      const now = Date.now()
      if (expiresAt <= now) return notificationResult('booking_ineligible')
      const sentKey = SENT_PREFIX + request.bookingId
      const stored = properties.getProperties()
      if (stored[sentKey]) return notificationResult('already_sent')

      for (const key of Object.keys(stored)) {
        if (key.startsWith(SENT_PREFIX) && Number(stored[key]) <= now) {
          properties.deleteProperty(key)
        }
      }

      const email = formatBookingEmail(fields, request.bookingId)
      MailApp.sendEmail(
        recipient,
        'NANU NAIL｜新預約已送達，等候您的確認',
        email.body,
        { name: 'NANU NAIL', htmlBody: email.htmlBody }
      )
      properties.setProperty(sentKey, String(expiresAt))
      return notificationResult('sent')
    } finally {
      lock.releaseLock()
    }
  } catch (error) {
    console.error('Booking notification failed.')
    return notificationResult('failed')
  }
}

function formatBookingEmail (fields, bookingId) {
  const start = new Date(fields.startAt.timestampValue)
  const dateTime = Utilities.formatDate(start, 'Asia/Taipei', 'yyyy/MM/dd HH:mm')
  const serviceName = fields.serviceName.stringValue
  const category = fields.designCategory?.stringValue?.trim()
  const design = [category === '未指定' ? '' : category, fields.designWorkTitle?.stringValue]
    .filter(Boolean).join('・')

  // Each selected add-on unit is stored as a separate Firestore array entry.
  const addOns = new Map()
  let addOnTotal = 0
  for (const value of fields.selectedAddOns?.arrayValue?.values || []) {
    const item = value.mapValue.fields
    const id = item.id.stringValue
    const price = firestoreNumber(item.price) || 0
    const addOn = addOns.get(id) || { name: item.name.stringValue, quantity: 0, total: 0 }
    addOn.quantity += 1
    addOn.total += price
    addOns.set(id, addOn)
    addOnTotal += price
  }

  const basePrice = firestoreNumber(fields.price)
  const totalPrice = firestoreNumber(fields.totalPrice)
  const quotePrice = totalPrice ?? basePrice
  const estimate = totalPrice ?? ((basePrice || 0) + addOnTotal)
  const priceLabel = quotePrice === 0 ? '私訊報價' : `NT$ ${estimate.toLocaleString('en-US')}`
  // The administration page deducts the 30-minute buffer from the base service.
  const baseDuration = firestoreNumber(fields.serviceDurationMinutes ?? fields.durationMinutes) || 0
  const workMinutes = Math.max(0, baseDuration - 30) + (firestoreNumber(fields.addOnDurationMinutes) || 0)
  const hours = Math.floor(workMinutes / 60)
  const minutes = workMinutes % 60
  const duration = [hours ? `${hours} 小時` : '', minutes || !hours ? `${minutes} 分鐘` : ''].filter(Boolean).join(' ')

  const addOnLines = Array.from(addOns.values(), addOn =>
    `${addOn.name} × ${addOn.quantity}（+NT$ ${addOn.total.toLocaleString('en-US')}）`
  )
  const title = '新預約已送達'
  const intro = '請在店家後台確認預約後回覆顧客。'
  const sections = [
    ['預約資訊', [
      ['狀態', '待確認'],
      ['預約時間', `${dateTime}（台北時間）`],
      ['預約編號', bookingId]
    ]],
    ['顧客資料', [
      ['姓名', fields.customerName?.stringValue || '未提供'],
      ['電話', fields.customerPhone?.stringValue || '未提供'],
      ['信箱', fields.customerEmail?.stringValue || '未提供']
    ]],
    ['服務明細', [
      ['服務項目', serviceName],
      ...(design ? [['款式', design]] : []),
      ['加購項目', addOnLines.join('\n') || '無'],
      ['預估施作時間', duration],
      ['預估金額', priceLabel]
    ]]
  ]
  const body = [
    `NANU NAIL｜${title}`,
    intro,
    ...sections.map(([heading, rows]) => [
      `【${heading}】`,
      ...rows.map(([label, value]) => `${label}：${value}`)
    ].join('\n'))
  ].join('\n\n')

  const details = sections.map(([heading, rows]) => `
    <h2 style="margin:22px 0 6px;font-size:16px;color:#52383f;">${heading}</h2>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">${rows.map(([label, value]) => `
      <tr>
        <td width="34%" valign="top" style="padding:9px 8px 9px 0;border-bottom:1px solid #f0e7e6;color:#675257;">${label}</td>
        <td valign="top" style="padding:9px 0;border-bottom:1px solid #f0e7e6;color:#302329;overflow-wrap:anywhere;">${escapeEmailHtml(value).replace(/\n/g, '<br>')}</td>
      </tr>`).join('')}
    </table>`).join('')

  const htmlBody = `<!doctype html>
<html lang="zh-Hant"><body style="margin:0;background:#f8f3f2;font-family:Arial,'Microsoft JhengHei',sans-serif;color:#302329;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8f3f2;">
    <tr><td align="center" style="padding:24px 12px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;">
        <tr><td style="padding:26px 24px;background:#52383f;color:#ffffff;">
          <p style="margin:0 0 10px;font-size:13px;letter-spacing:3px;">NANU NAIL</p>
          <h1 style="margin:0;font-size:26px;">${title}</h1>
          <p style="margin:12px 0 0;"><span style="display:inline-block;padding:4px 10px;border-radius:12px;background:#f4e4e2;color:#52383f;font-size:13px;">待確認</span></p>
        </td></tr>
        <tr><td style="padding:20px 24px 26px;font-size:14px;line-height:1.6;">
          <p style="margin:0;">${intro}</p>
          ${details}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`

  return { body, htmlBody }
}

function escapeEmailHtml (value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function firestoreNumber (field) {
  const value = field?.integerValue ?? field?.doubleValue
  return value === undefined ? undefined : Number(value)
}

function notificationResult (status) {
  return ContentService.createTextOutput(JSON.stringify({ status }))
    .setMimeType(ContentService.MimeType.JSON)
}
