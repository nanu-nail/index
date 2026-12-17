import {
  collectionGroup,
  collection,
  doc,
  getDoc,
  getDocs,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  updateDoc,
  where
} from 'firebase/firestore'
import { auth, db, firebaseConfigured } from './firebase'
import { overlapsClosure } from '../utils/bookingClosures'
import { getBookingMonthRange } from '../utils/bookingIncome'

export const DEFAULT_STAFF_ID = 'primary'
export const OPEN_HOUR = 10
export const CLOSE_HOUR = 19
const LEGACY_DURATION_MINUTES = 240
export const DEFAULT_DAILY_BOOKING_CAPACITY = 2
export const DEFAULT_BOOKING_SETTINGS = Object.freeze({
  openHour: OPEN_HOUR,
  closeHour: CLOSE_HOUR,
  timeZone: 'Asia/Taipei'
})

export function getTaipeiDateString (date = new Date()) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return `${values.year}-${values.month}-${values.day}`
}

export function getHourlyStartOptions (openHour = OPEN_HOUR, closeHour = CLOSE_HOUR) {
  return Array.from({ length: Math.max(0, closeHour - openHour) }, (_, index) => openHour + index)
}

// Keep existing whole-hour keys. Fractional hours use integer minutes to avoid float keys.
function endKey (hour) {
  return Number.isInteger(hour) ? String(hour) : 'm' + Math.round(hour * 60)
}

function occupiedRange (value, ends) {
  const hour = typeof value === 'number' ? value : value.startHour
  const start = Math.round(hour * 60)
  return { start, end: Number(ends[endKey(hour)]) || start + LEGACY_DURATION_MINUTES }
}

export function hasBookingTimeConflict (hour, duration, existingHours, endMinutesByStart = {}) {
  const start = Math.round(hour * 60)
  return existingHours.some(value => {
    const range = occupiedRange(value, endMinutesByStart)
    return start < range.end && start + duration > range.start
  })
}

export function getAvailableStartHours (date, service, existingHours = [], settings = DEFAULT_BOOKING_SETTINGS, now = new Date(), closures = [], endMinutesByStart = {}) {
  if (!date || !service) return []
  const duration = Number(service.durationMinutes)
  if (!Number.isSafeInteger(duration) || duration < 1) return []
  const openingHour = Number(settings.openHour)
  const closingHour = Number(settings.closeHour)
  const midnight = new Date(date + 'T00:00:00+08:00').getTime()
  const starts = new Set(getHourlyStartOptions(openingHour, closingHour))
  for (const value of existingHours) starts.add(occupiedRange(value, endMinutesByStart).end / 60)
  return [...starts].sort((a, b) => a - b).filter(hour => {
    const start = Math.round(hour * 60)
    return hour >= openingHour && midnight + start * 60000 > now &&
      start + duration <= closingHour * 60 &&
      !hasBookingTimeConflict(hour, duration, existingHours, endMinutesByStart) &&
      !overlapsClosure(start, start + duration, closures)
  })
}

function getTaipeiDateParts (date) {
  let value = date
  if (typeof date === 'string') value = new Date(`${date}T00:00:00+08:00`)
  else if (date && typeof date.toDate === 'function') value = date.toDate()
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(value)
  return Object.fromEntries(parts.map(part => [part.type, String(Number(part.value))]))
}

function scheduleDayRef (staffId, date) {
  const parts = getTaipeiDateParts(date)
  return doc(db, 'scheduleDays', staffId, 'years', parts.year, 'months', parts.month, 'days', parts.day)
}

function blockedDateDocumentId (date) {
  return String(new Date(`${date}T00:00:00+08:00`).getTime())
}

function bookingCapacityRef (date) {
  return doc(db, 'bookingCapacityOverrides', blockedDateDocumentId(date))
}

export async function getAvailability (date, staffId = DEFAULT_STAFF_ID) {
  if (!firebaseConfigured) throw new Error('Firebase 尚未設定，暫時無法載入即時可預約時段。')
  const [scheduleDay, blockedDate, capacityOverride, closure] = await Promise.all([
    getDoc(scheduleDayRef(staffId, date)),
    getDoc(doc(db, 'blockedDates', blockedDateDocumentId(date))),
    getDoc(bookingCapacityRef(date)),
    getDoc(doc(db, 'bookingClosures', blockedDateDocumentId(date)))
  ])
  return {
    closures: closure.exists() ? closure.data().ranges : [],
    endMinutesByStart: scheduleDay.exists() ? (scheduleDay.data().endMinutesByStart || {}) : {},
    locks: scheduleDay.exists() ? (scheduleDay.data().startHours || []).map(startHour => ({ startHour })) : [],
    blocked: blockedDate.exists() && blockedDate.data().active === true,
    capacity: capacityOverride.exists() ? Number(capacityOverride.data().capacity) : DEFAULT_DAILY_BOOKING_CAPACITY
  }
}

export async function getMonthlyAvailability (year, month, staffId = DEFAULT_STAFF_ID) {
  if (!firebaseConfigured) throw new Error('Firebase 尚未設定，暫時無法載入可預約日期。')
  const monthString = String(month).padStart(2, '0')
  const startDate = `${year}-${monthString}-01`
  const nextMonthDate = getTaipeiDateString(new Date(Date.UTC(year, month, 1)))
  const startAt = new Date(`${startDate}T00:00:00+08:00`)
  const endAt = new Date(`${nextMonthDate}T00:00:00+08:00`)
  const scheduleQuery = query(
    collectionGroup(db, 'days'),
    where('staffId', '==', staffId),
    where('date', '>=', startAt),
    where('date', '<', endAt)
  )
  const blockedQuery = query(
    collection(db, 'blockedDates'),
    where('date', '>=', startDate),
    where('date', '<', nextMonthDate)
  )
  const capacityQuery = query(
    collection(db, 'bookingCapacityOverrides'),
    where('date', '>=', startDate),
    where('date', '<', nextMonthDate)
  )
  const closureQuery = query(collection(db, 'bookingClosures'), where('date', '>=', startDate), where('date', '<', nextMonthDate))
  const [scheduleResult, blockedResult, capacityResult, closureResult] = await Promise.all([
    getDocs(scheduleQuery),
    getDocs(blockedQuery),
    getDocs(capacityQuery),
    getDocs(closureQuery)
  ])
  const availability = {}
  scheduleResult.docs.forEach((item) => {
    const data = item.data()
    const date = getTaipeiDateString(data.date.toDate())
    availability[date] = { locks: data.startHours || [], endMinutesByStart: data.endMinutesByStart || {}, blocked: false }
  })
  blockedResult.docs.forEach((item) => {
    const data = item.data()
    if (data.active === true) {
      availability[data.date] = {
        ...(availability[data.date] || { locks: [] }),
        blocked: true
      }
    }
  })
  capacityResult.docs.forEach((item) => {
    const data = item.data()
    availability[data.date] = {
      ...(availability[data.date] || { locks: [], blocked: false }),
      capacity: Number(data.capacity)
    }
  })
  closureResult.docs.forEach(item => {
    const data = item.data()
    availability[data.date] = { ...(availability[data.date] || { locks: [], blocked: false }), closures: data.ranges }
  })
  return availability
}

export async function getBookingSettings () {
  if (!firebaseConfigured) return { ...DEFAULT_BOOKING_SETTINGS }
  const snapshot = await getDoc(doc(db, 'businessSettings', 'booking'))
  return snapshot.exists()
    ? { ...DEFAULT_BOOKING_SETTINGS, ...snapshot.data(), configured: true }
    : { ...DEFAULT_BOOKING_SETTINGS, configured: false }
}

export async function createBooking ({ user, service, date, startHour, designCategory, designWork, selectedAddOnQuantities = {}, settings = DEFAULT_BOOKING_SETTINGS }) {
  if (!firebaseConfigured) throw new Error('Firebase 尚未設定，無法送出預約。')
  const bookingUser = user && typeof user.uid === 'string' && user.uid ? user : auth.currentUser
  if (!bookingUser || typeof bookingUser.uid !== 'string' || !bookingUser.uid) {
    throw new Error('登入完成但無法取得會員 ID，請重新登入後再送出預約。')
  }
  const userId = bookingUser.uid
  const startMinute = Math.round(startHour * 60)
  if (!service || !Number.isFinite(startHour) || startMinute / 60 !== startHour || startHour < settings.openHour || startHour >= settings.closeHour) {
    throw new Error('預約資料不完整，請重新選擇服務、日期與時段。')
  }

  const dateStart = new Date(`${date}T00:00:00+08:00`)
  const startAt = new Date(dateStart.getTime() + startMinute * 60000)
  if (!Number.isFinite(startAt.getTime()) || startAt <= new Date()) {
    throw new Error('所選時間已過，請重新選擇。')
  }

  const bookingRef = doc(collection(db, 'bookings'))
  const dayRef = scheduleDayRef(DEFAULT_STAFF_ID, date)
  const serviceRef = doc(db, 'services', service.id)
  const settingsRef = doc(db, 'businessSettings', 'booking')
  const blockedDateRef = doc(db, 'blockedDates', blockedDateDocumentId(date))
  const capacityRef = bookingCapacityRef(date)
  const closureRef = doc(db, 'bookingClosures', blockedDateDocumentId(date))

  await runTransaction(db, async (transaction) => {
    const [currentService, scheduleDay, currentSettingsSnapshot, blockedDateSnapshot, capacitySnapshot, closureSnapshot] = await Promise.all([
      transaction.get(serviceRef),
      transaction.get(dayRef),
      transaction.get(settingsRef),
      transaction.get(blockedDateRef),
      transaction.get(capacityRef),
      transaction.get(closureRef)
    ])

    if (blockedDateSnapshot.exists() && blockedDateSnapshot.data().active === true) {
      throw new Error('這一天已設為公休日，請重新選擇日期。')
    }

    if (!currentService.exists() || !currentService.data().active) {
      throw new Error('這項服務目前無法預約，請重新選擇。')
    }
    const currentHours = scheduleDay.exists() ? (scheduleDay.data().startHours || []) : []
    const dailyCapacity = capacitySnapshot.exists() ? Number(capacitySnapshot.data().capacity) : DEFAULT_DAILY_BOOKING_CAPACITY
    if (currentHours.length >= dailyCapacity) {
      throw new Error('這一天的預約名額已滿，請重新選擇日期。')
    }

    const current = currentService.data()
    const configuredAddOns = Array.isArray(current.addOns) ? current.addOns : []
    const selectedAddOns = []
    let addOnDurationMinutes = 0
    for (const [id, rawQuantity] of Object.entries(selectedAddOnQuantities || {})) {
      const quantity = Number(rawQuantity)
      const addon = configuredAddOns.find(option => option.id === id)
      if (!addon || !addon.name || !Number.isInteger(Number(addon.price)) || Number(addon.price) < 0) {
        throw new Error('加購選項已更新，請重新選擇後再送出。')
      }
      const maxQuantity = Number(addon.maxQuantity) || 10
      const addonDuration = Number(addon.durationMinutes) || 0
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > maxQuantity || maxQuantity < 1 || maxQuantity > 10) {
        throw new Error(`「${addon.name}」數量上限為 ${maxQuantity} 個，請重新選擇。`)
      }
      if (!Number.isSafeInteger(addonDuration) || addonDuration < 0) {
        throw new Error('加購施作時間設定無效，請聯絡店家。')
      }
      addOnDurationMinutes += addonDuration * quantity
      for (let unit = 0; unit < quantity; unit += 1) {
        selectedAddOns.push({ ...addon })
      }
    }
    const currentSettings = currentSettingsSnapshot.exists()
      ? { ...DEFAULT_BOOKING_SETTINGS, ...currentSettingsSnapshot.data() }
      : { ...DEFAULT_BOOKING_SETTINGS }
    const bookingMonth = Number(date.slice(0, 7).replace('-', ''))
    if (Array.isArray(currentSettings.openMonths) && !currentSettings.openMonths.includes(bookingMonth)) {
      throw new Error('此月份尚未開放預約，請選擇已開放的月份。')
    }
    if (startHour < currentSettings.openHour || startHour >= currentSettings.closeHour) {
      throw new Error('營業時段已更新，請重新選擇可預約時間。')
    }
    const serviceDurationMinutes = Number(current.durationMinutes)
    const currentDuration = serviceDurationMinutes + addOnDurationMinutes
    if (overlapsClosure(startMinute, startMinute + currentDuration, closureSnapshot.exists() ? closureSnapshot.data().ranges : [])) {
      throw new Error('所選服務時間與店家關閉時段重疊，請重新選擇。')
    }
    const currentCloseAt = new Date(`${date}T${String(currentSettings.closeHour).padStart(2, '0')}:00:00+08:00`)
    const currentEnd = new Date(startAt.getTime() + currentDuration * 60000)
    if (!Number.isSafeInteger(serviceDurationMinutes) || serviceDurationMinutes < 1 || !Number.isSafeInteger(currentDuration) || !Number.isFinite(currentEnd.getTime()) || currentEnd > currentCloseAt || startAt <= new Date()) {
      throw new Error('服務資料有更新，所選時間已無法預約，請重新選擇。')
    }

    const endMinutesByStart = scheduleDay.exists() ? (scheduleDay.data().endMinutesByStart || {}) : {}
    if (hasBookingTimeConflict(startHour, currentDuration, currentHours, endMinutesByStart)) {
      throw new Error('所選服務時間與既有預約重疊，請重新選擇。')
    }

    const nextHours = [...currentHours, startHour].sort((a, b) => a - b)
    transaction.set(dayRef, {
      staffId: DEFAULT_STAFF_ID,
      date: dateStart,
      startHours: nextHours,
      endMinutesByStart: { ...endMinutesByStart, [endKey(startHour)]: startMinute + currentDuration },
      lastAction: 'book',
      lastBookingId: bookingRef.id,
      lastStartHour: startHour,
      lastUserId: userId,
      updatedAt: serverTimestamp()
    })
    transaction.set(bookingRef, {
      userId,
      customerName: bookingUser.customerName || '',
      customerPhone: bookingUser.customerPhone || '',
      customerEmail: bookingUser.email || '',
      staffId: DEFAULT_STAFF_ID,
      date: dateStart,
      startAt,
      endAt: currentEnd,
      startHour,
      serviceId: service.id,
      serviceName: current.name,
      price: current.price,
      ...(selectedAddOns.length ? { selectedAddOns } : {}),
      durationMinutes: currentDuration,
      serviceDurationMinutes,
      addOnDurationMinutes,
      designCategory,
      designWorkTitle: designWork ? designWork.title : '',
      status: 'pending',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    })
  })

  return bookingRef.id
}

export async function getMyBookings (userId) {
  if (!firebaseConfigured || !userId) return []
  const bookingsQuery = query(
    collection(db, 'bookings'),
    where('userId', '==', userId),
    orderBy('date', 'desc'),
    orderBy('startHour', 'desc')
  )
  const result = await getDocs(bookingsQuery)
  return result.docs.map(item => ({ id: item.id, ...item.data() }))
}

export async function getAllBookings () {
  const result = await getDocs(query(collection(db, 'bookings'), orderBy('date', 'desc')))
  return result.docs.map(item => ({ id: item.id, ...item.data() }))
}

export async function getBookingsByMonth (month) {
  const { start, end } = getBookingMonthRange(month)
  if (!firebaseConfigured) throw new Error('Firebase 尚未設定，無法查詢歷史訂單。')
  const result = await getDocs(query(
    collection(db, 'bookings'),
    where('date', '>=', start),
    where('date', '<', end),
    orderBy('date', 'asc')
  ))
  return result.docs.map(item => ({ id: item.id, ...item.data() }))
    .sort((a, b) => a.date.toMillis() - b.date.toMillis() || Number(a.startHour) - Number(b.startHour))
}

export async function setBookingCustomerName (booking, customerName) {
  const name = String(customerName || '').trim()
  if (!name || name.length > 60) throw new Error('顧客姓名需為 1 至 60 個字。')
  await updateDoc(doc(db, 'bookings', booking.id), {
    customerName: name,
    updatedAt: serverTimestamp()
  })
}

export async function setBookingPrice (booking, totalPrice) {
  const amount = Number(totalPrice)
  if (!Number.isInteger(amount) || amount < 0) throw new Error('金額需為 0 或正整數。')
  await updateDoc(doc(db, 'bookings', booking.id), {
    totalPrice: amount,
    updatedAt: serverTimestamp()
  })
}

export async function setBookingStatus (booking, status) {
  if (!['confirmed', 'cancelled', 'completed'].includes(status)) throw new Error('不支援的預約狀態。')
  const bookingRef = doc(db, 'bookings', booking.id)
  const dayRef = scheduleDayRef(booking.staffId, booking.date)

  await runTransaction(db, async (transaction) => {
    const current = await transaction.get(bookingRef)
    if (!current.exists()) throw new Error('找不到這筆預約，請重新整理清單。')
    const data = current.data()
    const scheduleDay = status === 'cancelled' ? await transaction.get(dayRef) : null
    if (status === 'cancelled' && (!scheduleDay || !scheduleDay.exists())) {
      throw new Error('找不到這天的預約時段資料，請先聯絡系統管理員。')
    }
    const changes = { status, updatedAt: serverTimestamp() }
    if (status === 'confirmed') changes.confirmedAt = serverTimestamp()
    if (status === 'cancelled') changes.cancelledAt = serverTimestamp()
    transaction.update(bookingRef, changes)
    if (status === 'cancelled') {
      const currentHours = scheduleDay.data().startHours || []
      const endMinutesByStart = { ...(scheduleDay.data().endMinutesByStart || {}) }
      delete endMinutesByStart[endKey(data.startHour)]
      transaction.update(dayRef, {
        startHours: currentHours.filter(hour => hour !== data.startHour),
        endMinutesByStart,
        lastAction: 'cancel',
        lastBookingId: bookingRef.id,
        lastStartHour: data.startHour,
        lastUserId: data.userId,
        updatedAt: serverTimestamp()
      })
    }
    return data
  })
}

