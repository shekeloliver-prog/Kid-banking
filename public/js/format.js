const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const usdWhole = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

export const money = (cents) => usd.format(cents / 100);
/** $5 for whole amounts, $5.50 otherwise. */
export const moneyCompact = (cents) => (cents % 100 === 0 ? usdWhole.format(cents / 100) : usd.format(cents / 100));
export const signedMoney = (cents) => (cents > 0 ? '+' : cents < 0 ? '−' : '') + usd.format(Math.abs(cents) / 100);

/** Parses what someone typed into a money box ("12", "12.5", "$1,200.05") to cents, or NaN. */
export function parseMoney(str) {
  const s = String(str).replace(/[$,\s]/g, '');
  if (!/^\d*\.?\d{0,2}$/.test(s) || s === '' || s === '.') return NaN;
  return Math.round(parseFloat(s) * 100);
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const weekdayName = (i) => WEEKDAYS[i];

export function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

/** A YYYY-MM-DD string as a local Date (no timezone shifting). */
export function ymdToDate(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function formatDay(ymd, opts = { weekday: 'short', month: 'short', day: 'numeric' }) {
  return ymdToDate(ymd).toLocaleDateString('en-US', opts);
}

export const localYmd = (date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

export function dayLabel(iso) {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  const key = localYmd(d);
  if (key === localYmd(today)) return 'Today';
  if (key === localYmd(yesterday)) return 'Yesterday';
  const sameYear = d.getFullYear() === today.getFullYear();
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

export const timeOnly = (iso) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

export function timeAgo(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 6) return `${Math.round(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function greeting() {
  const hour = new Date().getHours();
  return hour < 5 ? 'Up late' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
}

export function describeAllowance(a) {
  if (!a.active) return null;
  const when = a.freq === 'monthly' ? `on the ${ordinal(a.day)}` : `every ${a.freq === 'biweekly' ? 'other ' : ''}${weekdayName(a.day)}`;
  return `${moneyCompact(a.cents)} ${when}`;
}

export function inDays(iso) {
  const ms = new Date(iso).getTime() - Date.now();
  const days = Math.ceil(ms / 86400000);
  if (days <= 0) return 'later today';
  if (days === 1) return 'tomorrow';
  return `in ${days} days`;
}

export const CATEGORY = {
  food: { emoji: '🍕', label: 'Food' },
  games: { emoji: '🎮', label: 'Games' },
  toys: { emoji: '🧸', label: 'Toys' },
  books: { emoji: '📚', label: 'Books' },
  fun: { emoji: '🎬', label: 'Fun' },
  gifts: { emoji: '🎁', label: 'Gifts' },
  giving: { emoji: '💝', label: 'Giving' },
  other: { emoji: '✨', label: 'Other' },
};

// Spending breakdowns also include goal purchases, which aren't a category kids can pick.
export const CATEGORY_LABEL = { ...CATEGORY, goals: { emoji: '🎯', label: 'Savings goals' } };
export const CHORE_EMOJI = ['🧹', '🍽️', '🗑️', '🛏️', '🐕', '🌱', '🚗', '📚', '👕', '🧺', '🪥', '🧽'];
export const REPEAT_LABEL = { once: 'One time', daily: 'Every day', weekly: 'Every week' };

export const AVATARS = ['🦊', '🐼', '🐸', '🦄', '🐯', '🐙', '🦁', '🐧', '🐨', '🐶', '🐱', '🦖', '🚀', '⚽', '🎨', '🎮'];
export const COLORS = ['violet', 'blue', 'teal', 'green', 'amber', 'orange', 'pink', 'red'];
/** Extra avatars a kid unlocks by reaching a level: [emoji, level]. Same list as the server's. */
export const PREMIUM_AVATARS = [['🐢', 2], ['🦋', 2], ['🦉', 3], ['🐉', 4], ['🦈', 4], ['🦅', 5], ['🐺', 6], ['🦚', 7], ['🔥', 8], ['👑', 10]];

/** Starter ideas for chores, by age. Icons must be ones the server accepts (CHORE_EMOJI). */
export const CHORE_TEMPLATES = [
  { age: 'Ages 4–7', items: [
    { title: 'Make my bed', emoji: '🛏️', cents: 50, repeat: 'daily' },
    { title: 'Brush teeth', emoji: '🪥', cents: 25, repeat: 'daily' },
    { title: 'Put dirty clothes in the basket', emoji: '🧺', cents: 25, repeat: 'daily' },
    { title: 'Feed the pet', emoji: '🐕', cents: 50, repeat: 'daily' },
    { title: 'Help set the table', emoji: '🍽️', cents: 50, repeat: 'daily' },
  ] },
  { age: 'Ages 8–11', items: [
    { title: 'Take out the trash', emoji: '🗑️', cents: 100, repeat: 'weekly' },
    { title: 'Wipe the kitchen counter', emoji: '🧽', cents: 75, repeat: 'daily' },
    { title: 'Water the plants', emoji: '🌱', cents: 75, repeat: 'weekly' },
    { title: 'Fold the laundry', emoji: '👕', cents: 150, repeat: 'weekly' },
    { title: 'Walk the dog', emoji: '🐕', cents: 200, repeat: 'daily' },
    { title: 'Read for 20 minutes', emoji: '📚', cents: 100, repeat: 'daily' },
    { title: 'Vacuum my room', emoji: '🧹', cents: 200, repeat: 'weekly' },
  ] },
  { age: 'Ages 12+', items: [
    { title: 'Wash the car', emoji: '🚗', cents: 500, repeat: 'once' },
    { title: 'Mow the lawn', emoji: '🌱', cents: 800, repeat: 'weekly' },
    { title: 'Cook a simple dinner', emoji: '🍽️', cents: 400, repeat: 'once' },
    { title: 'Clean the bathroom', emoji: '🧽', cents: 400, repeat: 'weekly' },
    { title: 'Do a load of laundry', emoji: '🧺', cents: 300, repeat: 'weekly' },
    { title: 'Rake the leaves', emoji: '🌱', cents: 600, repeat: 'once' },
  ] },
];

/** "Due today", "Due tomorrow", "Due Fri, Oct 16" or "2 days overdue", for a YYYY-MM-DD due date and the family's `today`. */
export function dueText(due, today) {
  if (!due) return null;
  const days = Math.round((ymdToDate(due) - ymdToDate(today)) / 86400000);
  if (days === 0) return 'Due today';
  if (days === 1) return 'Due tomorrow';
  if (days === -1) return 'Overdue by 1 day';
  if (days < 0) return `Overdue by ${-days} days`;
  return `Due ${formatDay(due)}`;
}

/** "Oct 12 – 18" for a Monday-to-Sunday week. */
export function weekRange(start, end) {
  const a = ymdToDate(start);
  const b = ymdToDate(end);
  const month = (d) => d.toLocaleDateString('en-US', { month: 'short' });
  return a.getMonth() === b.getMonth() ? `${month(a)} ${a.getDate()} – ${b.getDate()}` : `${month(a)} ${a.getDate()} – ${month(b)} ${b.getDate()}`;
}

export const KUDOS_EMOJI = ['⭐', '🌟', '👏', '💪', '🎉', '🏆', '❤️', '🚀', '🧠', '🙌'];
export const CHEER_IDEAS = ['Great job today!', 'So proud of you', 'Thanks for helping out', 'Nice saving!', 'Way to go on that test', 'You stayed kind. I noticed!'];
export const GOAL_EMOJI = ['🎯', '🚲', '🎮', '🧸', '📱', '🎧', '👟', '🎸', '⚽', '🎨', '🚀', '📚', '🎁', '🏕️', '🛹', '🐶', '💝', '🐾', '🌍'];
