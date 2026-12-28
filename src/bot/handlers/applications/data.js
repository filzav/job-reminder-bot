import { parseBatchPipeLines, serializeApplicationsCsv } from '../../../csvUtils.js';
import { escapeHtml, formatLocalDate, formatLocalDateTime } from '../../formatters.js';
import { formatImportSummary, importBatchItems, sendChatActionSafe } from '../../helpers.js';

const ENABLE_TOKENS = new Set(['on', 'aktif', 'enable', 'enabled', 'true', '1', 'yes', 'ya']);
const DISABLE_TOKENS = new Set(['off', 'mati', 'nonaktif', 'disable', 'disabled', 'false', '0', 'no', 'tidak']);

export function registerApplicationDataHandlers(bot, { db, tzOffset, config }) {
  const backupDays = config?.autoBackupDays ?? 7;

  bot.command('exportapps', async (ctx) => {
    const totalCount = db.countApplications(ctx.chat.id);
    if (totalCount === 0) {
      return ctx.reply('ℹ️ Belum ada lamaran untuk di-export.');
    }
    const apps = db.listApplications(ctx.chat.id, null, 50_000, 0);
    await sendChatActionSafe(ctx, 'upload_document');
    const csv = serializeApplicationsCsv(apps);
    const today = formatLocalDate(new Date().toISOString(), tzOffset);
    const truncNote =
      totalCount > apps.length ? ` (dibatasi ${apps.length} dari ${totalCount} total)` : '';
    await ctx.replyWithDocument(
      { source: Buffer.from(csv, 'utf8'), filename: `applications-${today}.csv` },
      { caption: `📦 Backup ${apps.length} lamaran (${today})${truncNote}.` }
    );
  });

  bot.command('importapps', async (ctx) => {
    const raw = ctx.message.text.replace(/^\/importapps(@\w+)?\s*/i, '').trim();
    if (!raw) {
      return ctx.reply(
        [
          '📥 <b>Cara Import Batch Lamaran</b>',
          '',
          '<b>Cara 1 — Upload file .CSV</b> (misal hasil <code>/exportapps</code>) langsung ke chat ini.',
          '',
          '<b>Cara 2 — Kirim teks multi-baris:</b>',
          '<code>/importapps',
          'QA Engineer | Stockbit | Jakarta | https://... | interview | Selesai HR',
          'SDET | Fiserv | Dublin | https://... | applied | Prioritas',
          '</code>',
          '<i>Format kolom: Posisi | Perusahaan | Lokasi | URL | Status | Catatan (duplikat otomatis dilewati).</i>',
        ].join('\n'),
        { parse_mode: 'HTML', disable_web_page_preview: true }
      );
    }

    const stats = importBatchItems(db, ctx.chat.id, parseBatchPipeLines(raw));
    await ctx.reply(formatImportSummary(stats), { parse_mode: 'HTML' });
  });

  bot.command('autobackup', async (ctx) => {
    const arg = ctx.message.text.replace(/^\/autobackup(@\w+)?\s*/i, '').trim().toLowerCase();
    if (!arg) {
      const user = db.ensureUser(ctx.chat.id);
      const globallyDisabled = backupDays <= 0;
      const statusText = globallyDisabled
        ? 'Nonaktif (global via <code>AUTO_BACKUP_DAYS=0</code>)'
        : user.auto_backup_enabled
        ? `Aktif (setiap <b>${backupDays} hari</b>)`
        : 'Nonaktif';
      const lastBackup = user.last_backup_at
        ? escapeHtml(formatLocalDateTime(user.last_backup_at, tzOffset))
        : '<i>belum pernah dikirim</i>';
      return ctx.reply(
        [
          '📦 <b>Auto-Backup CSV Lamaran</b>',
          '',
          `Status: ${statusText}`,
          `Backup terakhir: ${lastBackup}`,
          '',
          '<i>Gunakan <code>/autobackup on</code> atau <code>/autobackup off</code> untuk mengubah, atau <code>/exportapps</code> untuk backup manual kapan saja.</i>',
        ].join('\n'),
        { parse_mode: 'HTML' }
      );
    }

    if (ENABLE_TOKENS.has(arg)) {
      db.setUserAutoBackup(ctx.chat.id, true);
      if (backupDays <= 0) {
        return ctx.reply(
          '✅ Preferensi auto-backup kamu diaktifkan, namun server saat ini menonaktifkan jadwal global (<code>AUTO_BACKUP_DAYS=0</code>).',
          { parse_mode: 'HTML' }
        );
      }
      return ctx.reply(
        `✅ Auto-backup CSV diaktifkan! Bot akan mengirim file CSV lamaran setiap <b>${backupDays} hari</b> (jika ada minimal 1 lamaran).`,
        { parse_mode: 'HTML' }
      );
    }

    if (DISABLE_TOKENS.has(arg)) {
      db.setUserAutoBackup(ctx.chat.id, false);
      return ctx.reply(
        '🔕 Auto-backup CSV otomatis dinonaktifkan. Kamu tetap bisa backup manual kapan saja lewat <code>/exportapps</code>.',
        { parse_mode: 'HTML' }
      );
    }

    return ctx.reply(
      'Format: <code>/autobackup on</code> atau <code>/autobackup off</code> (cek status dengan <code>/autobackup</code>).',
      { parse_mode: 'HTML' }
    );
  });
}
