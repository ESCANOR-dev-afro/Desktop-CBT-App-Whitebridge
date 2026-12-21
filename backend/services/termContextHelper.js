/**
 * termContextHelper.js
 *
 * Shared Zero-Schema-Modification helper for resolving active Academic Session & Term
 * context and strictly isolating SQLite session tables (`exam_sessions`,
 * `student_exam_sessions`, `answers`) across 1st Term, 2nd Term, and 3rd Term.
 */

const DEFAULT_SESSION = '2026/2027';
const DEFAULT_TERM = '1st Term';

function normalizeTermStr(raw) {
    return String(raw || '').trim().toLowerCase();
}

function normalizeSlotAlias(slot) {
    if (!slot || slot === 'ALL' || slot === 'All' || slot === 'All Slots') return null;
    const s = String(slot).trim().toLowerCase();
    if (s.includes('welcome') || s.includes('mock') || s === '1' || s.startsWith('1.') || s.startsWith('1 -') || s.startsWith('1:')) return 'welcome_test';
    if (s.includes('mid-term') || s.includes('midterm') || s.includes('mid_term') || s === 'ca' || s === 'ca_test' || s === '2' || s.startsWith('2.') || s.startsWith('2 -') || s.startsWith('2:')) return 'midterm_ca';
    if (s.includes('custom') || s === '4' || s.startsWith('4.') || s.startsWith('4 -') || s.startsWith('4:')) return 'custom_assessment';
    if (s.includes('terminal') || s.includes('examination') || s.includes('exam') || s === '3' || s.startsWith('3.') || s.startsWith('3 -') || s.startsWith('3:')) return 'examination';
    return s;
}

/**
 * Resolves canonical { termId, session, term } from explicit args or active `academic_terms` row.
 */
async function resolveTermContext(dbGet, { session = null, term = null, termId = null } = {}) {
    if (termId) {
        const byId = await dbGet(`SELECT id, name, session FROM academic_terms WHERE id = ?`, [termId]);
        if (byId) {
            return {
                termId: byId.id,
                session: byId.session || DEFAULT_SESSION,
                term: byId.name || DEFAULT_TERM
            };
        }
    }

    const reqSession = session ? String(session).trim() : null;
    const reqTerm = term ? String(term).trim() : null;

    if (reqSession && reqTerm) {
        const exact = await dbGet(
            `SELECT id, name, session FROM academic_terms WHERE LOWER(TRIM(session)) = LOWER(TRIM(?)) AND LOWER(TRIM(name)) = LOWER(TRIM(?)) ORDER BY id DESC LIMIT 1`,
            [reqSession, reqTerm]
        );
        return {
            termId: exact?.id || null,
            session: exact?.session || reqSession,
            term: exact?.name || reqTerm
        };
    }

    const activeRow = await dbGet(`SELECT id, name, session FROM academic_terms WHERE is_current = 1 ORDER BY id DESC LIMIT 1`);
    const finalSession = reqSession || activeRow?.session || DEFAULT_SESSION;
    const finalTerm = reqTerm || activeRow?.name || DEFAULT_TERM;

    let finalId = activeRow?.id || null;
    if (reqSession || reqTerm) {
        const matched = await dbGet(
            `SELECT id FROM academic_terms WHERE LOWER(TRIM(session)) = LOWER(TRIM(?)) AND LOWER(TRIM(name)) = LOWER(TRIM(?)) ORDER BY id DESC LIMIT 1`,
            [finalSession, finalTerm]
        );
        finalId = matched?.id || null;
    }

    return {
        termId: finalId,
        session: finalSession,
        term: finalTerm
    };
}

/**
 * Extracts first numeric question ID from delivered_questions_json (either `[1,2]` or `[{id:1},...]`).
 */
function extractDeliveredQuestionIds(deliveredJson) {
    if (!deliveredJson) return [];
    try {
        const parsed = typeof deliveredJson === 'string' ? JSON.parse(deliveredJson) : deliveredJson;
        if (!Array.isArray(parsed)) return [];
        const ids = [];
        for (const item of parsed) {
            const rawId = (item && typeof item === 'object') ? item.id : item;
            const n = parseInt(rawId, 10);
            if (!isNaN(n) && n > 0) ids.push(n);
        }
        return ids;
    } catch (_) {
        return [];
    }
}

/**
 * Zero-Schema-Modification Term Filter for `student_exam_sessions`.
 * Resolution order per row:
 *   1. `ses.exam_id` mapped against `academic_terms` (populated on all new inserts)
 *   2. Question IDs inside `ses.delivered_questions_json` looked up against `questions`
 *   3. Empty/unresolvable legacy fallback mapped strictly to `'2026/2027' | '1st Term'`
 */
async function filterStudentExamSessionsByTerm(dbAll, sesRows = [], { session, term, termId = null } = {}) {
    if (!Array.isArray(sesRows) || sesRows.length === 0) return [];

    const targetSessionNorm = normalizeTermStr(session || DEFAULT_SESSION);
    const targetTermNorm = normalizeTermStr(term || DEFAULT_TERM);

    const allTerms = await dbAll(`SELECT id, name, session FROM academic_terms`);
    const termMap = new Map();
    for (const t of (allTerms || [])) {
        termMap.set(Number(t.id), {
            session: normalizeTermStr(t.session || DEFAULT_SESSION),
            term: normalizeTermStr(t.name || DEFAULT_TERM)
        });
    }

    // Batch lookup question terms for rows where exam_id is NULL or unknown
    const qIdsToFetch = new Set();
    const rowFirstQId = new Map();

    for (const row of sesRows) {
        if (row.exam_id && termMap.has(Number(row.exam_id))) continue;
        const qIds = extractDeliveredQuestionIds(row.delivered_questions_json);
        if (qIds.length > 0) {
            rowFirstQId.set(row, qIds[0]);
            qIdsToFetch.add(qIds[0]);
        }
    }

    const questionTermMap = new Map();
    if (qIdsToFetch.size > 0) {
        try {
            const idList = Array.from(qIdsToFetch);
            const placeholders = idList.map(() => '?').join(',');
            const qRows = await dbAll(
                `SELECT id, COALESCE(NULLIF(TRIM(session), ''), ?) AS session, COALESCE(NULLIF(TRIM(term), ''), ?) AS term FROM questions WHERE id IN (${placeholders})`,
                [DEFAULT_SESSION, DEFAULT_TERM, ...idList]
            );
            for (const q of (qRows || [])) {
                questionTermMap.set(Number(q.id), {
                    session: normalizeTermStr(q.session),
                    term: normalizeTermStr(q.term)
                });
            }
        } catch (_) {}
    }

    return sesRows.filter((row) => {
        // 1. Authoritative exam_id match
        if (row.exam_id !== null && row.exam_id !== undefined) {
            const mappedTerm = termMap.get(Number(row.exam_id));
            if (mappedTerm) {
                return mappedTerm.session === targetSessionNorm && mappedTerm.term === targetTermNorm;
            }
            if (termId && Number(row.exam_id) === Number(termId)) {
                return true;
            }
        }

        // 2. Delivered question ID match (resolves all pre-existing legacy rows accurately)
        const firstQId = rowFirstQId.get(row);
        if (firstQId && questionTermMap.has(firstQId)) {
            const qTerm = questionTermMap.get(firstQId);
            return qTerm.session === targetSessionNorm && qTerm.term === targetTermNorm;
        }

        // 3. Unresolvable legacy fallback strictly mapped to 1st Term only
        return targetSessionNorm === normalizeTermStr(DEFAULT_SESSION) && targetTermNorm === normalizeTermStr(DEFAULT_TERM);
    });
}

module.exports = {
    DEFAULT_SESSION,
    DEFAULT_TERM,
    normalizeSlotAlias,
    resolveTermContext,
    extractDeliveredQuestionIds,
    filterStudentExamSessionsByTerm
};
