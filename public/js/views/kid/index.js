import { kidHome } from './home.js';
import { goalsView } from './goals.js';
import { kidActivityView } from './activity.js';
import { askView } from './ask.js';
import { kidChoresView } from './chores.js';
import { learnView, lessonView } from './learn.js';
import { upcomingPage } from '../upcoming.js';
import { moneyPage } from './money.js';

export const kidRoutes = [
  ['/', kidHome],
  ['/goals', goalsView],
  ['/chores', kidChoresView],
  ['/learn', learnView],
  ['/learn/:key', lessonView],
  ['/activity', kidActivityView],
  ['/ask', askView],
  ['/money', moneyPage()],
  ['/calendar', upcomingPage({ base: '/kid/upcoming', showKid: false, subtitle: 'Allowance days, chores to finish and goal dates.' })],
];
