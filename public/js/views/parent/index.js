import { homeView, kidsView } from './home.js';
import { kidView } from './kid.js';
import { requestsView } from './requests.js';
import { activityView } from './activity.js';
import { fundingView } from './funding.js';
import { settingsView } from './settings.js';
import { choresView } from './chores.js';
import { insightsView } from './insights.js';
import { moreView } from './more.js';
import { recapView } from './recap.js';
import { safetyView } from './safety.js';
import { upcomingPage } from '../upcoming.js';
import { logView } from './log.js';

export const parentRoutes = [
  ['/', homeView],
  ['/kids', kidsView],
  ['/kids/:id', kidView],
  ['/chores', choresView],
  ['/requests', requestsView],
  ['/activity', activityView],
  ['/insights', insightsView],
  ['/recap', recapView],
  ['/calendar', upcomingPage({ base: '/upcoming', showKid: true, subtitle: 'Allowance days, chores with due dates and goal dates.' })],
  ['/safety', safetyView],
  ['/log', logView],
  ['/more', moreView],
  ['/funding', fundingView],
  ['/settings', settingsView],
];
