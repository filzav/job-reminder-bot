import { APPS_PAGE_SIZE } from '../constants.js';
import {
  buildAppsListKeyboard,
  formatApplicationDetail,
  formatApplicationList,
} from '../formatters.js';
import { registerApplicationCrudHandlers } from './applications/crud.js';
import { registerApplicationEditorHandlers } from './applications/editor.js';
import { registerApplicationDataHandlers } from './applications/data.js';
import { registerApplicationReminderHandlers } from './applications/reminders.js';
import { registerCoverLetterHandlers } from './applications/coverLetter.js';

export function registerApplicationHandlers(bot, { db, matcher, pendingEdits, tzOffset, config }) {
  const detail = (app) => formatApplicationDetail(app, tzOffset);

  const renderAppsPage = (chatId, statusFilter = null, page = 1) => {
    const totalCount = db.countApplications(chatId, statusFilter);
    const totalPages = Math.max(1, Math.ceil(totalCount / APPS_PAGE_SIZE));
    const safePage = Math.min(totalPages, Math.max(1, page));
    const offset = (safePage - 1) * APPS_PAGE_SIZE;
    const apps = db.listApplications(chatId, statusFilter, APPS_PAGE_SIZE, offset);
    const counts = db.getApplicationCountsByStatus(chatId);
    const text = formatApplicationList(apps, statusFilter, counts, {
      page: safePage,
      totalPages,
      totalCount,
      offsetHours: tzOffset,
    });
    const extra = {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    };
    const replyMarkup = buildAppsListKeyboard(apps, statusFilter, safePage, totalPages, counts);
    if (replyMarkup) extra.reply_markup = replyMarkup;
    return { text, extra };
  };

  registerApplicationCrudHandlers(bot, { db, pendingEdits, detail, renderAppsPage });
  registerApplicationEditorHandlers(bot, { db, pendingEdits, detail });
  registerApplicationDataHandlers(bot, { db, tzOffset, config });
  registerApplicationReminderHandlers(bot, { db, detail, tzOffset });
  registerCoverLetterHandlers(bot, { db, matcher });
}
