<template>
  <div class="confirmed-calendar">
    <div class="confirmed-calendar-toolbar"><button type="button" aria-label="上個月" @click="$emit('change', -1)">‹</button><strong>{{ label }}</strong><button type="button" aria-label="下個月" @click="$emit('change', 1)">›</button></div>
    <div class="legend">
      <span v-if="history" class="completed">已完成</span>
      <span class="confirmed">已確認（待完成）</span>
      <span class="pending">待確認</span>
    </div>
    <div :class="{ 'history-calendar': history }">
      <div class="confirmed-calendar-weekdays"><span v-for="weekday in '日一二三四五六'" :key="weekday">{{ weekday }}</span></div>
      <div class="confirmed-calendar-grid">
        <div v-for="cell in cells" :key="cell.key" class="confirmed-calendar-cell" :class="{ 'confirmed-calendar-cell--empty': !cell.date }">
          <template v-if="cell.date">
            <strong>{{ cell.day }}</strong>
            <div v-if="cell.blockedDate" class="confirmed-calendar-event confirmed-calendar-closure"><b>店休</b><span v-if="cell.blockedDate.note">{{ cell.blockedDate.note }}</span></div>
            <div v-for="event in cell.events" :key="event.key" class="confirmed-calendar-event" :class="event.type === 'closure' ? 'confirmed-calendar-closure' : event.booking.status">
              <template v-if="event.type === 'closure'"><b>暫休</b><span>{{ formatMinute(event.range.startMinute) }}–{{ formatMinute(event.range.endMinute) }}</span></template>
              <template v-else>
                <b>{{ formatMinute(event.startMinute) }}</b>
                <span>{{ event.booking.customerName || event.booking.customerEmail || '未提供姓名' }}</span>
                <small>{{ event.booking.serviceName || '未留存服務名稱' }}</small>
                <span v-if="history" class="amount"><template v-if="event.amount !== null"><span class="currency">NT$ </span>{{ event.amount.toLocaleString('zh-TW') }}</template><template v-else>待填金額</template></span>
              </template>
            </div>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>

<script>
import { getTaipeiDateString } from '../services/bookings'
import { formatMinute } from '../utils/bookingClosures'
import { getBookingIncomeAmount } from '../utils/bookingIncome'

export default {
  name: 'AdminBookingCalendar',
  props: {
    month: { type: String, required: true },
    bookings: { type: Array, required: true },
    history: Boolean,
    blockedDates: { type: Array, default: () => [] },
    bookingClosures: { type: Array, default: () => [] }
  },
  computed: {
    label () {
      const [year, month] = this.month.split('-').map(Number)
      return new Intl.DateTimeFormat('zh-TW', { timeZone: 'UTC', year: 'numeric', month: 'long' })
        .format(new Date(Date.UTC(year, month - 1, 1)))
    },
    cells () {
      const [year, month] = this.month.split('-').map(Number)
      const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay()
      const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
      const bookingsByDate = {}
      this.bookings.forEach((booking) => {
        if (!['confirmed', 'pending'].includes(booking.status) && !(this.history && booking.status === 'completed')) return
        const date = getTaipeiDateString(booking.date.toDate ? booking.date.toDate() : new Date(booking.date))
        if (date.slice(0, 7) === this.month) {
          if (!bookingsByDate[date]) bookingsByDate[date] = []
          bookingsByDate[date].push(booking)
        }
      })
      const cells = Array.from({ length: firstWeekday }, (_, index) => ({ key: `empty-${index}`, date: '' }))
      for (let day = 1; day <= daysInMonth; day += 1) {
        const date = `${this.month}-${String(day).padStart(2, '0')}`
        const blockedDate = this.blockedDates.find(item => item.date === date && item.active)
        const closure = this.bookingClosures.find(item => item.date === date)
        const events = (bookingsByDate[date] || []).map(booking => ({
          key: `booking-${booking.id}`, type: 'booking', startMinute: Number(booking.startHour) * 60, booking,
          amount: this.history ? getBookingIncomeAmount(booking) : null
        }))
        if (!blockedDate && closure) {
          closure.ranges.forEach((range, index) => events.push({
            key: `closure-${index}`, type: 'closure', startMinute: range.startMinute, range
          }))
        }
        events.sort((a, b) => a.startMinute - b.startMinute || a.key.localeCompare(b.key))
        cells.push({ key: date, date, day, blockedDate, events })
      }
      while (cells.length % 7 !== 0) cells.push({ key: `empty-${cells.length}`, date: '' })
      return cells
    }
  },
  methods: {
    formatMinute
  }
}
</script>

<style scoped>
.confirmed-calendar{margin:8px 0 30px;padding:16px;border:1px solid var(--line);background:#fffdfa}
.confirmed-calendar-toolbar{display:grid;grid-template-columns:38px 1fr 38px;align-items:center;gap:10px;margin-bottom:12px}
.confirmed-calendar-toolbar strong{text-align:center;font:16px var(--serif);font-weight:400}
.confirmed-calendar-toolbar button{height:36px;border:1px solid var(--line);background:#fff;color:var(--ink);font:20px var(--sans);cursor:pointer}
.confirmed-calendar-weekdays,.confirmed-calendar-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:5px}
.confirmed-calendar-weekdays{text-align:center;color:var(--muted);font-size:12.666px}
.confirmed-calendar-weekdays span{padding:6px 0}
.confirmed-calendar-cell{min-width:0;min-height:94px;padding:5px;border:1px solid var(--line);background:#fff}
.confirmed-calendar-cell>strong{display:block;margin-bottom:5px;font-size:12.666px;font-weight:500}
.confirmed-calendar-cell--empty{visibility:hidden}
.confirmed-calendar-event{display:grid;gap:2px;margin:3px 0;padding:4px;border-left:2px solid #8b6c5c;background:#f5eee9;color:#53463f;font-size:11.666px;overflow-wrap:anywhere}
.confirmed-calendar-event b{font-size:11.666px}
.confirmed-calendar-event small{color:var(--muted);font-size:10.666px}

.legend{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;font-size:12px}
.legend span{padding:4px 8px;border-left:3px solid var(--accent)}
.confirmed-calendar-event{border-left-color:var(--accent,#8b6c5c)}
.completed{background:#eee9f3;color:#635274;--accent:#9983ad}
.confirmed{background:#e8f1e8;color:#415f46;--accent:#789579}
.pending{background:#fae8de;color:#874b35;--accent:#cf8768}
.confirmed-calendar-closure{background:#fff9e9}
.confirmed-calendar-event small{color:inherit}
@media(max-width:700px){
  .confirmed-calendar{padding:6px 3px}
  .confirmed-calendar-grid,.confirmed-calendar-weekdays{gap:2px}
  .confirmed-calendar-cell{min-height:65px;padding:3px 1px}
  .confirmed-calendar-cell>strong{margin-left:2px}
  .confirmed-calendar-event{padding:3px 1px;font-size:11px;text-align:center}
  .confirmed-calendar-event b{font:600 11px/1.3 Arial,sans-serif}
  .confirmed-calendar-event small,.currency{display:none}
  .history-calendar .confirmed-calendar-event small{display:block}
  .amount{font:11px/1.3 Arial,sans-serif}
}
</style>
