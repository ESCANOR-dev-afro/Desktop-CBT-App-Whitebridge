/**
 * calculatorPolicyService.js
 *
 * Zero-Database-Touch 3-Mode Calculator Delivery Policy Store.
 * Stores per-(session, term, class, subject, assessmentType) policies
 * in standalone JSON (backend/data/calculator_policies.json), defaulting
 * gracefully to "basic" when the file or matching policy entry is absent.
 */

const fs = require('fs');
const path = require('path');

const VALID_MODES = ['none', 'basic', 'scientific'];
const DEFAULT_MODE = 'basic';
const DATA_DIR = path.join(__dirname, '../data');
const DEFAULT_POLICY_PATH = path.join(DATA_DIR, 'calculator_policies.json');

function normalizeSubjectName(rawSubject) {
    if (!rawSubject || typeof rawSubject !== 'string') return '';
    const trimmed = rawSubject.trim().replace(/\s+/g, ' ');
    if (!trimmed) return '';

    const lower = trimmed.toLowerCase();
    if (lower === 'english' || lower === 'eng' || lower === 'english language') return 'English Language';
    if (lower === 'math' || lower === 'maths' || lower === 'mathematics') return 'Mathematics';
    if (lower === 'comp sci' || lower === 'computer' || lower === 'computer science' || lower === 'computer studies') return 'Computer Studies';
    if (lower === 'civics' || lower === 'civic education') return 'Civic Education';
    if (lower === 'agric' || lower === 'agriculture' || lower === 'agricultural science') return 'Agricultural Science';
    if (lower === 'sos' || lower === 'social studies') return 'Social Studies';
    if (lower === 'crs' || lower === 'christian religious studies' || lower === 'crk' || lower === 'crs/irs') return 'CRS';
    if (lower === 'irs' || lower === 'islamic religious studies' || lower === 'irk') return 'IRS';
    if (lower === 'basic tech' || lower === 'basic technology') return 'Basic Technology';
    if (lower === 'phe' || lower === 'p.h.e' || lower === 'physical and health education' || lower === 'physical & health education' || lower === 'physical health education') return 'PHE';
    if (lower === 'bus studies' || lower === 'business studies') return 'Business Studies';
    if (lower === 'home ec' || lower === 'home econ' || lower === 'home economics') return 'Home Economics';
    if (lower === 'account' || lower === 'accounting' || lower === 'financial accounting') return 'Financial Accounting';
    if (lower === 'literature' || lower === 'literature in english') return 'Literature in English';
    if (lower === 'history' || lower === 'nigerian history' || lower === 'nigeria history') return 'Nigeria History';
    if (lower === 'citizenship and heritage studies' || lower === 'citizenship and heritage' || lower === 'citizenship & heritage studies' || lower === 'chs' || lower === 'citizenship studies') return 'Citizenship and Heritage Studies';
    if (lower === 'computer hardware and gsm repair' || lower === 'computer hardware & gsm repair' || lower === 'gsm repair' || lower === 'computer hardware and gsm' || lower === 'computer hardware') return 'Computer hardware and GSM repair';
    if (lower === 'fine art' || lower === 'fine arts' || lower === 'cultural and creative arts' || lower === 'cultural & creative arts' || lower === 'creative arts' || lower === 'creative art' || lower === 'cca') return 'Fine Arts';
    if (lower === 'horticulture and crop production' || lower === 'horticulture and crop' || lower === 'horticulture & crop production') return 'Horticulture and Crop Production';

    return trimmed
        .split(' ')
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join(' ');
}

function normalizeSlot(rawSlot) {
    const clean = String(rawSlot || 'midterm_ca').trim().toLowerCase();
    if (!clean) return 'midterm_ca';
    if (clean.includes('welcome') || clean.includes('mock') || clean === '1' || clean.startsWith('1.') || clean.startsWith('1 -') || clean.startsWith('1:')) return 'welcome_test';
    if (clean.includes('mid-term') || clean.includes('midterm') || clean.includes('mid_term') || clean === 'ca' || clean === 'ca_test' || clean === '2' || clean.startsWith('2.') || clean.startsWith('2 -') || clean.startsWith('2:')) return 'midterm_ca';
    if (clean.includes('custom') || clean === '4' || clean.startsWith('4.') || clean.startsWith('4 -') || clean.startsWith('4:')) return 'custom_assessment';
    if (clean.includes('terminal') || clean.includes('examination') || clean.includes('exam') || clean === '3' || clean.startsWith('3.') || clean.startsWith('3 -') || clean.startsWith('3:')) return 'examination';
    return clean;
}

function normalizeMode(rawMode, strict = false) {
    const clean = String(rawMode || '').trim().toLowerCase();
    if (VALID_MODES.includes(clean)) return clean;
    if (strict) {
        throw new Error(`Invalid calculatorMode "${rawMode}". Expected one of: ${VALID_MODES.join(', ')}.`);
    }
    return DEFAULT_MODE;
}

function getClassVariations(rawClass) {
    if (!rawClass || typeof rawClass !== 'string') return [];
    const exact = rawClass.trim();
    if (!exact) return [];

    const stream = exact.replace(/\s+(Gold|Silver|Diamond|Green|Blue|Red|Yellow|Purple|Bronze|Ruby|Emerald|Pearl|[A-D])$/i, '').trim();
    const base = stream.replace(/\s+(Science|Art|Commercial)$/i, '').trim();

    return Array.from(new Set([exact, stream, base].filter(Boolean)));
}

function buildScopeKey({ session = '2026/2027', term = '1st Term', className = 'ALL', subject = '', assessmentType = 'midterm_ca' } = {}) {
    const normSession = String(session || '2026/2027').trim().toLowerCase();
    const normTerm = String(term || '1st Term').trim().toLowerCase();
    const normClass = String(className || 'ALL').trim().toLowerCase() || 'all';
    const normSubject = normalizeSubjectName(subject).toLowerCase();
    const normSlot = normalizeSlot(assessmentType);
    return `${normSession}|${normTerm}|${normClass}|${normSubject}|${normSlot}`;
}

class CalculatorPolicyService {
    constructor(policyPath = DEFAULT_POLICY_PATH) {
        this.policyPath = policyPath;
        this.policies = new Map();
        this.loadFromDisk();
    }

    loadFromDisk() {
        this.policies.clear();
        try {
            if (!fs.existsSync(this.policyPath)) return;
            const raw = fs.readFileSync(this.policyPath, 'utf8');
            if (!raw || !raw.trim()) return;
            const parsed = JSON.parse(raw);
            const entries = parsed && typeof parsed === 'object' ? (parsed.policies || parsed) : {};
            if (entries && typeof entries === 'object') {
                for (const [key, entry] of Object.entries(entries)) {
                    if (!entry || typeof entry !== 'object') continue;
                    const mode = normalizeMode(entry.calculatorMode || entry.calculator_mode, false);
                    this.policies.set(key, {
                        key,
                        session: entry.session || '2026/2027',
                        term: entry.term || '1st Term',
                        class: entry.class || 'ALL',
                        subject: entry.subject || '',
                        assessmentType: normalizeSlot(entry.assessmentType || entry.assessment_slot || entry.slot),
                        calculatorMode: mode,
                        updatedAt: entry.updatedAt || null,
                        updatedBy: entry.updatedBy || 'ADMIN'
                    });
                }
            }
        } catch (err) {
            console.warn('⚠️ [CalculatorPolicyService] Safe fallback on unreadable policy file:', err.message);
        }
    }

    saveToDisk() {
        const dir = path.dirname(this.policyPath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        const serialized = {};
        for (const [key, val] of this.policies.entries()) {
            serialized[key] = val;
        }
        const payload = JSON.stringify({
            version: 1,
            defaultMode: DEFAULT_MODE,
            updatedAt: new Date().toISOString(),
            policies: serialized
        }, null, 2);
        const tmpPath = `${this.policyPath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmpPath, payload, 'utf8');
        try {
            fs.renameSync(tmpPath, this.policyPath);
        } catch (_) {
            fs.writeFileSync(this.policyPath, payload, 'utf8');
            try { fs.unlinkSync(tmpPath); } catch (__) {}
        }
    }

    /**
     * Resolves calculator mode with class-arm fallback hierarchy,
     * gracefully falling back to "basic" when no matching policy exists.
     */
    getPolicy({ session = '2026/2027', term = '1st Term', className = null, subject = '', assessmentType = 'midterm_ca' } = {}) {
        const canonicalSubject = normalizeSubjectName(subject);
        const normSlot = normalizeSlot(assessmentType);

        if (!canonicalSubject) {
            return {
                session,
                term,
                class: className || 'ALL',
                subject: '',
                assessmentType: normSlot,
                calculatorMode: DEFAULT_MODE,
                isDefault: true
            };
        }

        const candidateClasses = [
            ...getClassVariations(className),
            'ALL',
            ''
        ];

        for (const cls of candidateClasses) {
            const key = buildScopeKey({
                session,
                term,
                className: cls || 'ALL',
                subject: canonicalSubject,
                assessmentType: normSlot
            });
            if (this.policies.has(key)) {
                return {
                    ...this.policies.get(key),
                    isDefault: false
                };
            }
        }

        return {
            session,
            term,
            class: className || 'ALL',
            subject: canonicalSubject,
            assessmentType: normSlot,
            calculatorMode: DEFAULT_MODE,
            isDefault: true
        };
    }

    /**
     * Persists a calculator policy entry to backend/data/calculator_policies.json.
     */
    setPolicy({ session = '2026/2027', term = '1st Term', className = 'ALL', subject, assessmentType = 'midterm_ca', calculatorMode, updatedBy = 'ADMIN' }) {
        const canonicalSubject = normalizeSubjectName(subject);
        if (!canonicalSubject) {
            throw new Error('subject is required to save calculator policy.');
        }
        const validatedMode = normalizeMode(calculatorMode, true);
        const normSession = String(session || '2026/2027').trim() || '2026/2027';
        const normTerm = String(term || '1st Term').trim() || '1st Term';
        const normClass = className ? String(className).trim() : 'ALL';
        const normSlot = normalizeSlot(assessmentType);

        const key = buildScopeKey({
            session: normSession,
            term: normTerm,
            className: normClass,
            subject: canonicalSubject,
            assessmentType: normSlot
        });

        const entry = {
            key,
            session: normSession,
            term: normTerm,
            class: normClass,
            subject: canonicalSubject,
            assessmentType: normSlot,
            calculatorMode: validatedMode,
            updatedAt: new Date().toISOString(),
            updatedBy
        };

        this.policies.set(key, entry);
        this.saveToDisk();
        return entry;
    }
}

module.exports = new CalculatorPolicyService();
module.exports.CalculatorPolicyService = CalculatorPolicyService;
module.exports.VALID_MODES = VALID_MODES;
module.exports.DEFAULT_MODE = DEFAULT_MODE;
module.exports.normalizeSubjectName = normalizeSubjectName;
module.exports.normalizeSlot = normalizeSlot;
module.exports.normalizeMode = normalizeMode;
module.exports.buildScopeKey = buildScopeKey;
