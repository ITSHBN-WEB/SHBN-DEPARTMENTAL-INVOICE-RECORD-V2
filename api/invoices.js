const { Pool } = require('@neondatabase/serverless');

// Malaysia is a fixed UTC+8 offset year-round (no daylight saving), so we
// can format display dates deterministically without any timezone library.
function formatDateTime(d) {
  if (!d) return '';
  const date = new Date(d);
  const kl = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const pad = n => String(n).padStart(2, '0');
  const day = pad(kl.getUTCDate());
  const month = pad(kl.getUTCMonth() + 1);
  const year = kl.getUTCFullYear();
  let hour = kl.getUTCHours();
  const minute = pad(kl.getUTCMinutes());
  const ampm = hour >= 12 ? 'PM' : 'AM';
  hour = hour % 12;
  if (hour === 0) hour = 12;
  return `${day}.${month}.${year} ${pad(hour)}.${minute}${ampm}`;
}

// date_received comes back from SQL as a plain "YYYY-MM-DD" string
// (see to_char() in SELECT_COLUMNS below) — just reformat it to match
// the "dd.MM.yyyy" style the rest of the app already displays.
function formatDateOnly(dateStr) {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-');
  return `${d}.${m}.${y}`;
}

// Explicit column list (rather than SELECT *) so we can force
// date_received to a plain "YYYY-MM-DD" string via to_char(). Without
// this, the driver can hand back a Date object for plain DATE columns
// that shifts by a day depending on timezone — to_char sidesteps that
// entirely by never letting it become a Date object in the first place.
const SELECT_COLUMNS = `
  id, supplier, main_department, sub_department, inv_odo_no, po_no,
  to_char(date_received, 'YYYY-MM-DD') AS date_received,
  total_carton, total_amount, record_by, key_in_by, date_key_in,
  status, created_at, completed_at
`;

function rowToObject(r) {
  return {
    id: r.id,
    supplier: r.supplier,
    main_department: r.main_department,
    sub_department: r.sub_department,
    inv_odo_no: r.inv_odo_no,
    po_no: r.po_no,
    date: formatDateTime(r.created_at),             // matches the old Sheets "DATE" column display
    date_received: formatDateOnly(r.date_received),  // "dd.MM.yyyy", matches the old format
    total_carton: r.total_carton,
    total_amount: r.total_amount,
    record_by: r.record_by,
    key_in_by: r.key_in_by,
    date_key_in: formatDateTime(r.date_key_in),      // matches the old Sheets "DATE KEY IN" display
    status: r.status,
    created_at: r.created_at ? new Date(r.created_at).toISOString() : '',
    completed_at: r.completed_at ? new Date(r.completed_at).toISOString() : ''
  };
}

// Sub-department groups (from the SUB-DEPARTMENT GROUP sheet). Used so that
// invoices recorded under the retired EG main department still show up in the
// Hardline / Softline Invoice Summary according to their sub-department.
const HARDLINE_SUBS = ['BATTERY','HOUSEHOLD','ELECTRICAL','HARDWARE','CAR ACCESSORIES','STATIONERY',
  'SPORTS','TOYS','GIFT','FESTIVAL','FURNITURE','GARDENING','LINEN FURNISHING','LUGGAGE'];
const SOFTLINE_SUBS = ['SLIPPERS','BACK TO SCHOOL','LADIES','GENTS',"GENTS' FOOTWEAR",'BABY / INFANT',
  'BABY ACCESSORIES','CHILDREN'];

async function newEntry(pool, body) {
  if (!body.date_received) {
    return { success: false, error: 'Date of Received is required.' };
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO invoices
         (supplier, main_department, sub_department, inv_odo_no, po_no,
          date_received, total_carton, total_amount, record_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING id`,
      [
        body.supplier || '',
        body.main_department || '',
        body.sub_department || '',
        body.inv_odo_no || '',
        body.po_no || '',
        body.date_received,
        (body.total_carton === '' || body.total_carton == null) ? null : Number(body.total_carton),
        (body.total_amount === '' || body.total_amount == null) ? null : Number(body.total_amount),
        body.record_by || ''
      ]
    );
    return { success: true, id: rows[0].id };
  } catch (err) {
    if (err.code === '23505') {
      return { success: false, error: 'Duplicate Input — an invoice with this Inv/ODO No and PO No already exists.' };
    }
    throw err;
  }
}

// Bulk entry: inserts many invoices in ONE statement, so it is all-or-nothing
// (Postgres treats a single INSERT as atomic). Duplicates are pre-checked so
// the app can tell the user exactly which rows (by index) already exist,
// instead of a vague database error.
async function newEntries(pool, body) {
  const rows = Array.isArray(body.entries) ? body.entries : [];
  if (rows.length === 0) return { success: false, error: 'No invoices to submit.' };
  if (rows.length > 200) return { success: false, error: 'Too many invoices in one batch (max 200).' };

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r.supplier || !r.main_department || !r.sub_department || !r.inv_odo_no || !r.po_no || !r.date_received || !r.record_by) {
      return { success: false, error: `Row ${i + 1} is missing a required field.` };
    }
  }

  // Duplicates inside the batch itself
  const seen = new Map();
  const dupIdx = [];
  rows.forEach((r, i) => {
    const key = r.inv_odo_no + '\u0000' + r.po_no;
    if (seen.has(key)) { dupIdx.push(i); } else { seen.set(key, i); }
  });
  if (dupIdx.length) {
    return { success: false, error: 'Duplicate Input — the same Inv/ODO No and PO No appears more than once in the list.', duplicates: dupIdx };
  }

  // Duplicates already in the database
  const existing = await pool.query(
    `SELECT inv_odo_no, po_no FROM invoices
     WHERE (inv_odo_no, po_no) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [rows.map(r => r.inv_odo_no), rows.map(r => r.po_no)]
  );
  if (existing.rows.length) {
    const exist = new Set(existing.rows.map(r => r.inv_odo_no + '\u0000' + r.po_no));
    const duplicates = [];
    rows.forEach((r, i) => { if (exist.has(r.inv_odo_no + '\u0000' + r.po_no)) duplicates.push(i); });
    return { success: false, error: 'Duplicate Input — some invoices already exist. Nothing was submitted.', duplicates };
  }

  const params = [];
  const values = rows.map(r => {
    params.push(
      r.supplier, r.main_department, r.sub_department, r.inv_odo_no, r.po_no,
      r.date_received,
      (r.total_carton === '' || r.total_carton == null) ? null : Number(r.total_carton),
      (r.total_amount === '' || r.total_amount == null) ? null : Number(r.total_amount),
      r.record_by
    );
    const b = params.length - 9;
    return `($${b+1},$${b+2},$${b+3},$${b+4},$${b+5},$${b+6},$${b+7},$${b+8},$${b+9})`;
  });

  try {
    await pool.query(
      `INSERT INTO invoices
         (supplier, main_department, sub_department, inv_odo_no, po_no,
          date_received, total_carton, total_amount, record_by)
       VALUES ${values.join(',')}`,
      params
    );
    return { success: true, count: rows.length };
  } catch (err) {
    if (err.code === '23505') {
      return { success: false, error: 'Duplicate Input — an invoice with the same Inv/ODO No and PO No already exists. Nothing was submitted.' };
    }
    throw err;
  }
}

async function listPending(pool) {
  const { rows } = await pool.query(
    `SELECT ${SELECT_COLUMNS} FROM invoices WHERE status = 'PENDING' ORDER BY created_at DESC`
  );
  return { success: true, data: rows.map(rowToObject) };
}

// Lightweight count used by Control Tower's polling (GET ?action=pending),
// matching the same { pendingCount } shape the other apps' endpoints use.
// A plain COUNT(*) is cheap in Postgres with the status index — no need
// for the sheet-index workaround the old Apps Script backend needed.
async function countPending(pool) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM invoices WHERE status = 'PENDING'`
  );
  return rows[0].count;
}

// Powers the app's Home dashboard: pending count per main department plus
// the 6 most recent activities, in one round trip. An "activity" is an
// invoice being ADDED (created_at) or COMPLETED (completed_at). Each half
// is limited to 6 before the union so Postgres only has to look at the
// newest rows via the created_at / completed_at indexes.
async function homeSummary(pool) {
  const [countsRes, recentRes] = await Promise.all([
    pool.query(
      `SELECT main_department, COUNT(*)::int AS count
       FROM invoices WHERE status = 'PENDING' GROUP BY main_department`
    ),
    pool.query(
      `SELECT * FROM (
         (SELECT 'ADDED' AS type, inv_odo_no, supplier, main_department,
                 sub_department, record_by AS by_user, created_at AS happened_at
          FROM invoices ORDER BY created_at DESC LIMIT 6)
         UNION ALL
         (SELECT 'COMPLETED' AS type, inv_odo_no, supplier, main_department,
                 sub_department, key_in_by AS by_user, completed_at AS happened_at
          FROM invoices WHERE completed_at IS NOT NULL
          ORDER BY completed_at DESC LIMIT 6)
       ) recent
       ORDER BY happened_at DESC LIMIT 6`
    )
  ]);

  const counts = { HARDLINE: 0, SOFTLINE: 0, EG: 0, CONSIGNMENT: 0 };
  countsRes.rows.forEach(r => { counts[r.main_department] = r.count; });

  const recent = recentRes.rows.map(r => ({
    type: r.type,
    inv_odo_no: r.inv_odo_no,
    supplier: r.supplier,
    main_department: r.main_department,
    sub_department: r.sub_department,
    by: r.by_user || '',
    at: new Date(r.happened_at).toISOString()
  }));

  return { success: true, counts, recent };
}

async function listCompleted(pool, monthsBack) {
  const { rows } = await pool.query(
    `SELECT ${SELECT_COLUMNS} FROM invoices
     WHERE status = 'COMPLETED'
       AND completed_at >= now() - make_interval(months => $1)
     ORDER BY completed_at DESC`,
    [monthsBack || 4]
  );
  return { success: true, data: rows.map(rowToObject) };
}

// Used for both the Admin Printable Report (mainDept/subDept omitted)
// and the Invoice Summary tab (both supplied).
// Admin: find completed invoices by Inv/ODO No across ALL history (no date
// window). Partial match, case-insensitive; capped so a very short search
// can't return thousands of rows.
async function searchCompleted(pool, term) {
  const t = String(term || '').trim();
  if (t.length < 2) return { success: true, data: [], limited: false };
  const escaped = t.replace(/[\\%_]/g, m => '\\' + m);
  const { rows } = await pool.query(
    `SELECT ${SELECT_COLUMNS} FROM invoices
     WHERE status = 'COMPLETED' AND inv_odo_no ILIKE $1
     ORDER BY completed_at DESC NULLS LAST
     LIMIT 101`,
    ['%' + escaped + '%']
  );
  return { success: true, data: rows.slice(0, 100).map(rowToObject), limited: rows.length > 100 };
}

async function listReport(pool, startDate, endDate, mainDept, subDept, subDepts) {
  if (!startDate || !endDate) {
    return { success: false, error: 'Both a start and end date are required.' };
  }
  const conditions = [`created_at >= $1::date`, `created_at < ($2::date + interval '1 day')`];
  const params = [startDate, endDate];
  if (mainDept) {
    const group = mainDept === 'HARDLINE' ? HARDLINE_SUBS : mainDept === 'SOFTLINE' ? SOFTLINE_SUBS : null;
    params.push(mainDept);
    if (group) {
      params.push(group);
      conditions.push(`(main_department = $${params.length - 1} OR (main_department = 'EG' AND sub_department = ANY($${params.length}::text[])))`);
    } else {
      conditions.push(`main_department = $${params.length}`);
    }
  }
  if (Array.isArray(subDepts) && subDepts.length) {
    params.push(subDepts.map(String));
    conditions.push(`sub_department = ANY($${params.length}::text[])`);
  } else if (subDept) { params.push(subDept); conditions.push(`sub_department = $${params.length}`); }

  const { rows } = await pool.query(
    `SELECT ${SELECT_COLUMNS} FROM invoices WHERE ${conditions.join(' AND ')} ORDER BY created_at ASC`,
    params
  );
  return { success: true, data: rows.map(rowToObject) };
}

async function updateEntry(pool, body) {
  if (!body.date_received) {
    return { success: false, error: 'Date of Received is required.' };
  }
  try {
    const { rowCount } = await pool.query(
      `UPDATE invoices SET
         supplier = $1, main_department = $2, sub_department = $3,
         inv_odo_no = $4, po_no = $5, date_received = $6,
         total_carton = $7, total_amount = $8, record_by = $9,
         key_in_by = COALESCE($11, key_in_by)
       WHERE id = $10`,
      [
        body.supplier || '',
        body.main_department || '',
        body.sub_department || '',
        body.inv_odo_no || '',
        body.po_no || '',
        body.date_received,
        (body.total_carton === '' || body.total_carton == null) ? null : Number(body.total_carton),
        (body.total_amount === '' || body.total_amount == null) ? null : Number(body.total_amount),
        body.record_by || '',
        body.id,
        body.key_in_by ? String(body.key_in_by) : null   // only sent when Admin amends a completed record
      ]
    );
    if (rowCount === 0) return { success: false, error: 'Record not found' };
    return { success: true };
  } catch (err) {
    if (err.code === '23505') {
      return { success: false, error: 'Duplicate Input — another invoice with this Inv/ODO No and PO No already exists.' };
    }
    throw err;
  }
}

async function completeEntry(pool, body) {
  if (!body.key_in_by) {
    return { success: false, error: 'Key In By is required.' };
  }
  const { rowCount } = await pool.query(
    `UPDATE invoices SET
       key_in_by = $1, date_key_in = now(), status = 'COMPLETED', completed_at = now()
     WHERE id = $2`,
    [body.key_in_by, body.id]
  );
  if (rowCount === 0) return { success: false, error: 'Record not found' };
  return { success: true };
}

async function deleteEntry(pool, body) {
  const { rowCount } = await pool.query(`DELETE FROM invoices WHERE id = $1`, [body.id]);
  if (rowCount === 0) return { success: false, error: 'Record not found' };
  return { success: true };
}

module.exports = async (req, res) => {
  // Allows index.html on GitHub Pages (a different origin) to call this,
  // and lets Control Tower's dashboard poll it with a plain GET.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // GET ?action=pending — lightweight pending-count endpoint for Control
  // Tower's dashboard, matching the shape the other apps' endpoints use
  // ({ pendingCount }). Everything else still goes through POST below.
  if (req.method === 'GET') {
    if (req.query && req.query.action === 'pending') {
      const pool = new Pool({ connectionString: process.env.DATABASE_URL });
      try {
        const pendingCount = await countPending(pool);
        return res.status(200).json({ pendingCount });
      } catch (err) {
        return res.status(200).json({ pendingCount: 0, error: err.message });
      } finally {
        await pool.end();
      }
    }
    return res.status(200).json({ status: 'SHBN Invoice API is running' });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });

  try {
    const { action, ...body } = req.body || {};
    let result;
    switch (action) {
      case 'newEntry':       result = await newEntry(pool, body); break;
      case 'newEntries':     result = await newEntries(pool, body); break;
      case 'listPending':    result = await listPending(pool); break;
      case 'listCompleted':  result = await listCompleted(pool, body.monthsBack); break;
      case 'searchCompleted': result = await searchCompleted(pool, body.term); break;
      case 'listReport':     result = await listReport(pool, body.startDate, body.endDate); break;
      case 'listSummary':    result = await listReport(pool, body.startDate, body.endDate, body.mainDepartment, body.subDepartment, body.subDepartments); break;
      case 'updateEntry':    result = await updateEntry(pool, body); break;
      case 'completeEntry':  result = await completeEntry(pool, body); break;
      case 'deleteEntry':    result = await deleteEntry(pool, body); break;
      case 'homeSummary':    result = await homeSummary(pool); break;
      default: result = { success: false, error: 'Unknown action: ' + action };
    }
    res.status(200).json(result);
  } catch (err) {
    res.status(200).json({ success: false, error: err.message });
  } finally {
    await pool.end();
  }
};
