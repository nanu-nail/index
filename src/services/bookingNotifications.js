const notificationUrl = process.env.VUE_APP_BOOKING_NOTIFICATION_URL

export async function requestBookingNotification (user, bookingId) {
  if (!notificationUrl) return

  const endpoint = new URL(notificationUrl)
  if (endpoint.origin !== 'https://script.google.com' ||
      !/^\/macros\/s\/[\w-]+\/exec$/.test(endpoint.pathname) ||
      endpoint.search || endpoint.hash) {
    throw new Error('Invalid booking notification URL')
  }

  const idToken = await user.getIdToken()
  await fetch(endpoint.href, {
    method: 'POST',
    mode: 'no-cors',
    credentials: 'omit',
    keepalive: true,
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify({ bookingId, idToken })
  })
}
