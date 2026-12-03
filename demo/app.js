// Meetups near you: loads events and shows when each one starts.

function formatWhen(date) {
  return date.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function daysUntil(date) {
  const days = Math.ceil((date - Date.now()) / 86400000);
  return days <= 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
}

function calendarLink(event, date) {
  const start = date.toISOString().replace(/[-:]|\.\d{3}/g, '');
  return `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(event.title)}&dates=${start}/${start}&location=${encodeURIComponent(event.place)}`;
}

// "Remind me" buttons only make sense if notifications aren't blocked.
const canRemind = Notification.permission !== 'denied';

async function load() {
  const events = await (await fetch('/api/events')).json();
  const list = document.getElementById('events');
  for (const event of events) {
    const date = new Date(event.at);
    const li = document.createElement('li');
    li.innerHTML = `
      <div class="when">${formatWhen(date)}</div>
      <div class="title">${event.title}</div>
      <div class="place">${event.place}</div>
      <div class="row"><span class="soon">${daysUntil(date)}</span><span>${canRemind ? '<a class="cal" href="#" onclick="return false">Remind me</a> ' : ''}<a class="cal" href="${calendarLink(event, date)}">Add to calendar</a></span></div>`;
    list.appendChild(li);
  }
  document.getElementById('status').textContent = `${events.length} events`;
}

load();
