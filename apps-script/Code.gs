const NOTIFICATION_WINDOW_MS = 24 * 60 * 60 * 1000
const SENT_PREFIX = 'sent:'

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

      const start = new Date(fields.startAt.timestampValue)
      const dateTime = Utilities.formatDate(start, 'Asia/Taipei', 'yyyy/MM/dd HH:mm')
      MailApp.sendEmail(
        recipient,
        '有新預約待確認',
        '時間：' + dateTime + '\n服務：' + fields.serviceName.stringValue +
          '\n預約編號：' + request.bookingId + '\n請登入店家後台查看。'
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

function notificationResult (status) {
  return ContentService.createTextOutput(JSON.stringify({ status }))
    .setMimeType(ContentService.MimeType.JSON)
}
