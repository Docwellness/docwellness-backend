/**
 * DESTRUCTIVE, IRREVERSIBLE. Removes a chosen set of patients, not all of them:
 *   --expired        every patient the admin panel shows in the "Expired" stage
 *                    (same rule as controllers/admin/userController.js:
 *                    latest request + last plan week, see utils/patientJourney.js)
 *   --email <addr>   one named patient, matched EXACTLY (case-insensitive); repeat the flag
 *
 * At least one of the two is required, so a bare run never selects anything.
 * Each selected patient is erased with the same cascade as the dietician
 * "delete patient data" feature (utils/patientDataDeletion.js), then the User
 * document, then the Supabase auth identity. Dieticians, admins and the
 * catalog are never touched: only `role: 'patient'` accounts can be selected.
 *
 * Targets whichever database MONGODB_URI points at (there is no prod override,
 * on purpose). Run it with prod's own MONGODB_URI / MONGODB_TLS_CA_BASE64 in the
 * environment, the same way scripts/delete-all-patients.js is run.
 *
 * Usage:
 *   node scripts/delete-expired-and-named-patients.js --expired --email a@b.com   # dry run
 *   node scripts/delete-expired-and-named-patients.js --expired --email a@b.com --execute
 *
 * Flags:
 *   --execute           actually delete (without it: dry run, nothing changes)
 *   --yes               skip the typed confirmation (non-TTY only)
 *   --keep-supabase     do NOT delete Supabase auth identities (Mongo only)
 */

const readline = require('readline');

const normalizeEmail = (e) => String(e || '').trim().toLowerCase();

/** Parse argv into { expired, emails, execute, yes, keepSupabase, error }. */
function parseArgs(argv) {
  const out = { expired: false, emails: [], execute: false, yes: false, keepSupabase: false, error: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--expired') out.expired = true;
    else if (a === '--execute') out.execute = true;
    else if (a === '--yes') out.yes = true;
    else if (a === '--keep-supabase') out.keepSupabase = true;
    else if (a === '--email') {
      const v = normalizeEmail(argv[i + 1]);
      if (!v || v.startsWith('--') || !v.includes('@')) {
        out.error = '--email needs a full email address';
        return out;
      }
      out.emails.push(v);
      i += 1;
    } else {
      out.error = `Unknown argument: ${a}`;
      return out;
    }
  }
  if (!out.error && !out.expired && out.emails.length === 0) {
    out.error = 'Nothing selected: pass --expired and/or --email <address>';
  }
  return out;
}

/**
 * Work out who would be deleted. Returns { targets: [{ user, reasons[] }], missingEmails[] }.
 * Pure selection: reads only, never deletes.
 */
async function selectTargets({ expired, emails }, { User, DietPlanRequest, DietPlan, computeStage, loadPlanEndDays }) {
  const byId = new Map();
  const add = (user, reason) => {
    const key = String(user._id);
    if (!byId.has(key)) byId.set(key, { user, reasons: [] });
    byId.get(key).reasons.push(reason);
  };

  const missingEmails = [];
  for (const email of emails) {
    // Exact match, case-insensitive; never a substring or regex of user input.
    const found = await User.find({ role: 'patient', email })
      .collation({ locale: 'en', strength: 2 })
      .select('_id email supabaseUserId profile.fullName')
      .lean();
    if (found.length === 0) missingEmails.push(email);
    found.forEach((u) => add(u, `email ${email}`));
  }

  if (expired) {
    const patients = await User.find({ role: 'patient' }).select('_id email supabaseUserId profile.fullName').lean();
    const ids = patients.map((p) => p._id);
    const rows = await DietPlanRequest.aggregate([
      { $match: { patient: { $in: ids } } },
      { $sort: { createdAt: -1 } },
      { $group: { _id: '$patient', doc: { $first: '$$ROOT' } } },
    ]);
    const requests = new Map(rows.map((r) => [String(r._id), r.doc]));
    const drafts = new Set(
      (await DietPlan.distinct('patientId', { status: { $in: ['Draft', 'Finalized'] }, patientId: { $in: ids } })).map(String)
    );
    const endDays = await loadPlanEndDays([...requests.keys()], requests);
    for (const p of patients) {
      const key = String(p._id);
      const stage = computeStage({
        request: requests.get(key) || null,
        hasDraftPlan: drafts.has(key),
        endDay: endDays.get(key) || null,
      }).stage;
      if (stage === 'expired') add(p, 'stage expired');
    }
  }

  return { targets: [...byId.values()], missingEmails };
}

const maskEmail = (e) => {
  const [local = '', domain = ''] = String(e || '').split('@');
  return `${local.slice(0, 1)}${'*'.repeat(Math.max(local.length - 1, 1))}@${domain}`;
};

async function promptTypedConfirmation(expected) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => rl.question(`\nType exactly "${expected}" to proceed: `, resolve));
  rl.close();
  return answer.trim() === expected;
}

function describeTarget() {
  const m = (process.env.MONGODB_URI || '').match(/^mongodb(?:\+srv)?:\/\/(?:[^@]*@)?([^/?]+)(?:\/([^/?]+))?/i);
  return { host: m && m[1], db: m && m[2] };
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.error) {
    console.error(opts.error);
    process.exit(1);
  }

  require('dns').setServers(['8.8.8.8', '1.1.1.1']);
  require('dotenv').config();

  console.log(opts.execute ? '=== EXECUTING selected patient deletion ===' : '=== DRY RUN (pass --execute to delete) ===');
  const { host, db } = describeTarget();
  if (!host) {
    console.error('Could not parse MONGODB_URI - aborting.');
    process.exit(1);
  }
  console.log(`Target: ${host}${db ? ` / ${db}` : ' (db name not in URI)'}`);

  await require('../config/database')();
  const { User, DietPlanRequest, DietPlan } = require('../models');
  const { computeStage } = require('../utils/patientJourney');
  const { loadPlanEndDays } = require('../utils/planEnd');
  const { CATEGORY_KEYS, countPatientData, erasePatientCompletely } = require('../utils/patientDataDeletion');

  const { targets, missingEmails } = await selectTargets(opts, { User, DietPlanRequest, DietPlan, computeStage, loadPlanEndDays });

  missingEmails.forEach((e) => console.warn(`No patient found for ${maskEmail(e)} - skipped.`));
  if (targets.length === 0) {
    console.log('\nNo patients selected - nothing to do.');
    process.exit(0);
  }

  console.log(`\n${targets.length} patient(s) selected:`);
  console.table(
    targets.map((t) => ({
      id: String(t.user._id),
      name: t.user.profile?.fullName || '',
      email: maskEmail(t.user.email),
      why: t.reasons.join(', '),
    }))
  );

  const ids = targets.map((t) => t.user._id);
  const counts = await countPatientData(ids, CATEGORY_KEYS);
  counts.users = targets.length;
  console.log('\n=== Would delete ===');
  console.table(
    Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .map(([collection, matched]) => ({ collection, matched }))
  );

  if (!opts.execute) {
    console.log('\nDry run - nothing deleted. Check the list above, then re-run with --execute.');
    process.exit(0);
  }

  if (!opts.yes) {
    if (!process.stdin.isTTY) {
      console.error('\n--execute in a non-interactive shell requires --yes. Aborting.');
      process.exit(1);
    }
    if (!(await promptTypedConfirmation(`DELETE ${targets.length} PATIENTS`))) {
      console.log('Confirmation did not match - aborting. Nothing deleted.');
      process.exit(1);
    }
  }

  let done = 0;
  for (const { user } of targets) {
    await erasePatientCompletely(user, { deleteSupabase: !opts.keepSupabase });
    done += 1;
    console.log(`  deleted ${done}/${targets.length}: ${maskEmail(user.email)}`);
  }

  require('../utils/auditLog').logAuditEvent('selected_patients_deleted', { patientCount: done, expired: opts.expired });
  console.log(`\n=== DONE === ${done} patient(s) removed. Dieticians, admins and the catalog were not touched.`);
  process.exit(0);
}

module.exports = { parseArgs, selectTargets, maskEmail };

if (require.main === module) {
  main().catch((err) => {
    console.error('Deletion failed:', err);
    process.exit(1);
  });
}
