/**
 * authRoutes.js
 * 
 * Authentication and Exam Session Management Routes for Desktop CBT App.
 * Handles student authentication, case-insensitive surname verification,
 * session lock checking, active exam session creation/resume, and dynamic subjects fetching.
 */

const express = require('express');
const router = express.Router();
const db = require('./database');
const workstationManager = require('./services/workstationManager');
const calculatorPolicyService = require('./services/calculatorPolicyService');
const workstationLockStore = require('./services/workstationLockStore');
const examRetakeService = require('./services/examRetakeService');
const { resolveTermContext, filterStudentExamSessionsByTerm } = require('./services/termContextHelper');

/**
 * Utility helper to run SQL queries returning a single row as a Promise.
 */
function dbGet(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row);
        });
    });
}

/**
 * Utility helper to run SQL SELECT queries returning multiple rows as a Promise.
 */
function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows);
        });
    });
}

/**
 * Utility helper to run SQL queries modifying data (INSERT, UPDATE) as a Promise.
 */
function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this); // contains lastID and changes
        });
    });
}

/**
 * Normalizes and standardizes subject names:
 * - Trims leading/trailing whitespace and compresses multiple spaces.
 * - Converts canonical aliases (e.g. "English" -> "English Language", "Maths" -> "Mathematics").
 * - Capitalizes each word strictly into Title Case format.
 */
function normalizeSubjectName(rawSubject) {
    if (!rawSubject || typeof rawSubject !== 'string') return '';
    let trimmed = rawSubject.trim().replace(/\s+/g, ' ');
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
    if (lower === 'phe' || lower === 'physical and health education' || lower === 'physical & health education') return 'PHE';
    if (lower === 'bus studies' || lower === 'business studies') return 'Business Studies';
    if (lower === 'home ec' || lower === 'home econ' || lower === 'home economics') return 'Home Economics';
    if (lower === 'account' || lower === 'accounting' || lower === 'financial accounting') return 'Financial Accounting';
    if (lower === 'literature' || lower === 'literature in english') return 'Literature in English';
    if (lower === 'history' || lower === 'nigerian history' || lower === 'nigeria history') return 'Nigeria History';
    if (lower === 'citizenship and heritage studies' || lower === 'citizenship and heritage' || lower === 'citizenship & heritage studies' || lower === 'chs' || lower === 'citizenship studies') return 'Citizenship and Heritage Studies';
    if (lower === 'computer hardware and gsm repair' || lower === 'computer hardware & gsm repair' || lower === 'gsm repair' || lower === 'computer hardware and gsm' || lower === 'computer hardware') return 'Computer hardware and GSM repair';

    return trimmed.split(' ')
        .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join(' ');
}

/**
 * Returns class variations for arm stream matching:
 * e.g. "JSS 1 Gold" -> ["JSS 1 Gold", "JSS 1"]
 * e.g. "SS 1 Science" -> ["SS 1 Science", "SS 1"]
 * e.g. "SS 1 Science Gold" -> ["SS 1 Science Gold", "SS 1 Science", "SS 1"]
 */
function getClassVariations(rawClass) {
    if (!rawClass || typeof rawClass !== 'string') return [];
    const exact = rawClass.trim();
    if (!exact) return [];

    const stream = exact.replace(/\s+(Gold|Silver|Diamond|Green|Blue|Red|Yellow|Purple|Bronze|Ruby|Emerald|Pearl|[A-D])$/i, '').trim();
    const base = stream.replace(/\s+(Science|Art|Commercial)$/i, '').trim();

    const set = new Set([exact, stream, base].filter(Boolean));
    return Array.from(set);
}

/**
 * Resolves active status for a specific class and subject combination.
 * Must satisfy BOTH conditions:
 * 1. is_active === 1 (Admin explicitly toggled Exam Activation Status to ACTIVE).
 * 2. Total uploaded questions in bank > 0.
 */
async function isSubjectActiveForClass(studentClass, subject) {
    try {
        await checkDailyAutoReset();

        const normSub = String(subject || '').trim();
        if (!normSub) return false;

        let isActiveConfig = false;
        const classVars = getClassVariations(studentClass);

        for (const cls of classVars) {
            const classCfg = await dbGet(
                `SELECT is_active FROM exam_configs WHERE LOWER(class) = LOWER(?) AND LOWER(subject) = LOWER(?)`,
                [cls, normSub]
            );
            if (classCfg && classCfg.is_active !== undefined && classCfg.is_active !== null) {
                if (classCfg.is_active === 1) {
                    isActiveConfig = true;
                    break;
                }
            }

            const assessCfg = await dbGet(
                `SELECT is_active FROM assessment_configs WHERE LOWER(class) = LOWER(?) AND LOWER(subject) = LOWER(?) AND is_active = 1 LIMIT 1`,
                [cls, normSub]
            );
            if (assessCfg && assessCfg.is_active === 1) {
                isActiveConfig = true;
                break;
            }
        }

        if (!isActiveConfig) {
            const generalCfg = await dbGet(
                `SELECT is_active FROM exam_configs WHERE (class IS NULL OR TRIM(class) = '') AND LOWER(subject) = LOWER(?)`,
                [normSub]
            );
            if (generalCfg && generalCfg.is_active !== undefined && generalCfg.is_active !== null) {
                isActiveConfig = generalCfg.is_active === 1;
            } else {
                const assessGenCfg = await dbGet(
                    `SELECT is_active FROM assessment_configs WHERE (class IS NULL OR TRIM(class) = '') AND LOWER(subject) = LOWER(?) AND is_active = 1 LIMIT 1`,
                    [normSub]
                );
                if (assessGenCfg && assessGenCfg.is_active === 1) {
                    isActiveConfig = true;
                } else {
                    const subRec = await dbGet(`SELECT is_active FROM subjects WHERE LOWER(name) = LOWER(?)`, [normSub]);
                    if (subRec && subRec.is_active !== undefined && subRec.is_active !== null) {
                        isActiveConfig = subRec.is_active === 1;
                    }
                }
            }
        }

        // Condition 1: If admin has not explicitly toggled is_active === 1, paper is INACTIVE
        if (!isActiveConfig) {
            return false;
        }

        // Condition 2: Question bank count > 0 for this subject & class scope
        let fetchQuestionsSql = `SELECT COUNT(*) as cnt FROM questions WHERE LOWER(subject) = LOWER(?)`;
        const params = [normSub.toLowerCase()];
        if (classVars.length > 0) {
            const placeholders = classVars.map(() => 'LOWER(class) = LOWER(?)').join(' OR ');
            fetchQuestionsSql += ` AND (class IS NULL OR TRIM(class) = '' OR ${placeholders})`;
            params.push(...classVars);
        }

        const qCount = await dbGet(fetchQuestionsSql, params);
        if (!qCount || qCount.cnt <= 0) {
            const genQCount = await dbGet(`SELECT COUNT(*) as cnt FROM questions WHERE LOWER(subject) = LOWER(?)`, [normSub.toLowerCase()]);
            if (!genQCount || genQCount.cnt <= 0) {
                return false; // No questions uploaded -> INACTIVE / NOT SCHEDULED
            }
        }

        return true;
    } catch (e) {
        return false;
    }
}

/**
 * GET /api/subjects
 * 
 * Dynamically fetches all unique exam subjects from master defaults,
 * uploaded question bank papers, and student course registrations.
 * Applies strict Title Case normalization and alias deduplication.
 */
router.get('/subjects', async (req, res, next) => {
    try {
        const className = req.query.class || req.query.class_name || req.query.className;
        let subjectsList = [];

        if (className) {
            const mapped = await dbAll(
                `SELECT subject_name FROM class_subjects WHERE LOWER(class_name) = LOWER(?) ORDER BY id ASC`,
                [String(className).trim()]
            );
            if (mapped && mapped.length > 0) {
                subjectsList = mapped.map(m => m.subject_name);
            }
        }

        if (subjectsList.length === 0) {
            const activeSubjects = await dbAll(`SELECT name FROM subjects WHERE is_active = 1 ORDER BY name ASC`);
            subjectsList = activeSubjects.map(s => s.name);
        }

        return res.status(200).json({
            success: true,
            class: className || 'ALL',
            count: subjectsList.length,
            subjects: subjectsList
        });

    } catch (error) {
        console.error('❌ [Get Subjects Error]:', error);
        next(error);
    }
});

/**
 * Normalizes surname for compound, hyphenated, spaced, or underscore variations:
 * Strips all whitespace, hyphens, underscores, and forces uppercase.
 * e.g. "EKONG-PAUL" -> "EKONGPAUL", "EKONG PAUL" -> "EKONGPAUL", "Ekong_Paul" -> "EKONGPAUL"
 */
function normalizeSurname(str) {
    return (str || '')
        .toString()
        .toUpperCase()
        .replace(/[\s\-_]/g, '')
        .trim();
}

/**
 * POST /api/student/login (Aliases: /api/login, /api/auth/student-login, /api/auth/login)
 * 
 * Authenticates student using registration_no (normalized uppercase e.g. AWA26270042) & surname (compound normalized).
 * Unique registration numbers prevent collisions between students sharing identical surnames.
 */
const handleStudentLogin = async (req, res, next) => {
    try {
        const { reg_number, registration_no, regNo, regNumber, surname, password, workstation_ip } = req.body;

        const rawReg = registration_no || reg_number || regNo || regNumber;
        const rawPass = surname || password;

        const formattedRegNumber = rawReg ? String(rawReg).trim().toUpperCase() : '';
        const formattedSurname = rawPass ? String(rawPass).trim().toUpperCase() : '';
        const normalizedInputSurname = normalizeSurname(rawPass);
        const clientIp = workstation_ip || req.ip || '127.0.0.1';

        // 1. Missing Inputs validation
        if (!formattedRegNumber) {
            return res.status(400).json({
                success: false,
                field: "regNumber",
                message: "Please enter your Registration Number."
            });
        }

        if (!normalizedInputSurname) {
            return res.status(400).json({
                success: false,
                field: "surname",
                message: "Please enter your Surname."
            });
        }

        // Step b: Query matching student record strictly by registration_no (guarantees collision safety)
        const studentSql = `
            SELECT id, reg_number, registration_no, surname, first_name, class, assigned_subject, class_id, academic_term_id, password
            FROM students 
            WHERE (TRIM(UPPER(COALESCE(registration_no, reg_number))) = ? OR TRIM(UPPER(reg_number)) = ?)
        `;
        let student = await dbGet(studentSql, [formattedRegNumber, formattedRegNumber]);

        // 2. Unknown Candidate
        if (!student) {
            console.log(`⚠️ [Login Unknown Reg Number]: Registration Number "${formattedRegNumber}" not found in database.`);
            return res.status(401).json({
                success: false,
                field: "regNumber",
                message: "Registration number not found. Please verify your ID slip."
            });
        }

        // Step c: Verify compound normalized surname/password
        const dbSurname = String(student.surname || '').trim().toUpperCase();
        const normalizedDbSurname = normalizeSurname(student.surname);
        const crypto = require('crypto');
        const passHash = crypto.createHash('sha256').update(formattedSurname).digest('hex');

        const isSurnameMatch = normalizedDbSurname === normalizedInputSurname || dbSurname === formattedSurname;
        const isPasswordMatch = student.password && (
            student.password === passHash ||
            student.password === formattedSurname ||
            normalizeSurname(student.password) === normalizedInputSurname
        );

        // 3. Password / Surname Mismatch
        if (!isSurnameMatch && !isPasswordMatch) {
            console.log(`⚠️ [Login Password Mismatch]: Candidate Reg Number "${formattedRegNumber}" exists, but entered surname "${formattedSurname}" (normalized: "${normalizedInputSurname}") did not match DB surname "${student.surname}" (normalized: "${normalizedDbSurname}").`);
            return res.status(401).json({
                success: false,
                field: "surname",
                message: "Incorrect surname. Enter ONLY your Surname in ALL CAPS."
            });
        }

        // Step d: Resolve current active academic term & class_id
        const termCtx = await resolveTermContext(dbGet);
        student.academic_term_id = termCtx.termId || student.academic_term_id || null;

        if (!student.class_id && student.class) {
            const classRow = await dbGet(`SELECT id FROM classes WHERE LOWER(name) = LOWER(?)`, [student.class.trim()]);
            if (classRow) student.class_id = classRow.id;
        }

        // Step e: Retrieve or reuse active exam session ID strictly for current (session, term)
        const sessionCheckSql = `
            SELECT id, status, is_locked 
            FROM exam_sessions 
            WHERE student_id = ? AND status = 'active' AND is_locked = 0
              AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?))
              AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))
            ORDER BY id DESC 
            LIMIT 1
        `;
        const existingSession = await dbGet(sessionCheckSql, [student.id, termCtx.session, termCtx.term]);

        let sessionId;
        let isResumed = false;

        // Step f: Prioritize active unexpired retake session from examRetakeService (Zero-DB),
        // then check unexpired active exam session in student_exam_sessions.
        let activeSessionObj = null;
        const studentRegNumber = student.registration_no || student.reg_number || '';
        const activeRetakeRec = examRetakeService.getActiveRetakeSessionForStudent({
            studentId: student.id,
            regNumber: studentRegNumber
        });

        if (activeRetakeRec && activeRetakeRec.activeRetakeSession &&
            String(activeRetakeRec.session || '').trim().toLowerCase() === termCtx.session.toLowerCase() &&
            String(activeRetakeRec.term || '').trim().toLowerCase() === termCtx.term.toLowerCase()) {
            const activeRetake = activeRetakeRec.activeRetakeSession;
            const now = new Date();
            const expiresAt = new Date(activeRetake.expiresAt);
            const nodeForLock = workstationManager.resolveNode(req);
            const lockState = workstationLockStore.getLockState({
                nodeId: nodeForLock?.node_id,
                ip: nodeForLock?.ip || clientIp,
                studentReg: studentRegNumber,
                sessionId: activeRetake.retakeSessionId
            });
            const pausedSeconds = Math.floor((Number(lockState.effectivePausedMs) || 0) / 1000);
            const remainingSeconds = Math.max(0, Math.floor((expiresAt.getTime() + pausedSeconds * 1000 - now.getTime()) / 1000));
            const calcPolicy = calculatorPolicyService.getPolicy({
                session: activeRetakeRec.session,
                term: activeRetakeRec.term,
                className: activeRetakeRec.className || student.class,
                subject: activeRetakeRec.subject,
                assessmentType: activeRetakeRec.assessmentSlot
            });

            activeSessionObj = {
                session_id: activeRetake.retakeSessionId,
                student_id: student.id,
                subject: activeRetakeRec.subject,
                class: activeRetakeRec.className || student.class,
                assessment_slot: activeRetakeRec.assessmentSlot,
                session: activeRetakeRec.session,
                term: activeRetakeRec.term,
                is_retake: true,
                sitting_number: activeRetake.sittingNumber || 2,
                started_at: activeRetake.startedAt,
                expires_at: activeRetake.expiresAt,
                duration_minutes: activeRetake.durationMinutes || 15,
                duration_seconds: remainingSeconds,
                calculatorMode: calcPolicy.calculatorMode,
                calculator_mode: calcPolicy.calculatorMode,
                lockState,
                delivered_questions: activeRetake.deliveredQuestions || [],
                selected_answers: activeRetake.answers || {},
                saved_answers: activeRetake.answers || {}
            };
            sessionId = activeRetake.retakeSessionId;
            isResumed = true;
        }

        const activeSesCandidates = !activeSessionObj ? await dbAll(
            `SELECT * FROM student_exam_sessions WHERE student_id = ? AND status = 'IN_PROGRESS' ORDER BY session_id DESC`,
            [student.id]
        ) : [];
        const termFilteredActiveSes = activeSesCandidates.length > 0
            ? await filterStudentExamSessionsByTerm(dbAll, activeSesCandidates, termCtx)
            : [];
        const activeSesRow = termFilteredActiveSes[0] || null;

        // Fetch candidate's saved answers strictly joined with active term questions
        let answersMap = {};
        if (activeSesRow) {
            const savedAnswerRows = await dbAll(
                `SELECT a.question_id, a.selected_option
                 FROM answers a
                 JOIN questions q ON a.question_id = q.id
                 WHERE a.student_id = ?
                   AND LOWER(TRIM(COALESCE(NULLIF(TRIM(q.session), ''), '2026/2027'))) = LOWER(TRIM(?))
                   AND LOWER(TRIM(COALESCE(NULLIF(TRIM(q.term), ''), '1st Term'))) = LOWER(TRIM(?))`,
                [student.id, termCtx.session, termCtx.term]
            );
            for (const r of (savedAnswerRows || [])) {
                answersMap[r.question_id] = r.selected_option;
            }
        }

        if (activeSesRow) {
            let deliveredQuestions = [];
            try { deliveredQuestions = JSON.parse(activeSesRow.delivered_questions_json || '[]'); } catch (_) {}

            const now = new Date();
            const sessionDurationMinutes = Number(activeSesRow.duration_minutes) > 0 ? Number(activeSesRow.duration_minutes) : 15;
            const expiresAt = activeSesRow.expires_at ? new Date(activeSesRow.expires_at) : new Date(now.getTime() + sessionDurationMinutes * 60 * 1000);

            if (expiresAt.getTime() > now.getTime() && deliveredQuestions.length > 0) {
                const nodeForLock = workstationManager.resolveNode(req);
                const lockState = workstationLockStore.getLockState({
                    nodeId: nodeForLock?.node_id,
                    ip: nodeForLock?.ip || clientIp,
                    studentReg: student.registration_no || student.reg_number,
                    sessionId: activeSesRow.session_id
                });
                const pausedSeconds = Math.floor((Number(lockState.effectivePausedMs) || 0) / 1000);
                const remainingSeconds = Math.max(0, Math.floor((expiresAt.getTime() + pausedSeconds * 1000 - now.getTime()) / 1000));
                let selectedAnswers = {};
                try { selectedAnswers = JSON.parse(activeSesRow.selected_answers_json || '{}'); } catch (_) {}

                // Merge session snapshot answers with live answers table (answers table takes precedence)
                const mergedAnswers = { ...selectedAnswers, ...answersMap };
                const activeTermRec = await dbGet(`SELECT session, name FROM academic_terms WHERE is_current = 1 LIMIT 1`);
                const calcPolicy = calculatorPolicyService.getPolicy({
                    session: activeTermRec?.session || '2026/2027',
                    term: activeTermRec?.name || '1st Term',
                    className: activeSesRow.class_name || student.class,
                    subject: activeSesRow.subject_name,
                    assessmentType: activeSesRow.assessment_slot || 'midterm_ca'
                });

                activeSessionObj = {
                    session_id: activeSesRow.session_id,
                    student_id: student.id,
                    subject: activeSesRow.subject_name,
                    class: activeSesRow.class_name || student.class,
                    started_at: activeSesRow.started_at,
                    expires_at: activeSesRow.expires_at,
                    duration_minutes: sessionDurationMinutes,
                    duration_seconds: remainingSeconds,
                    calculatorMode: calcPolicy.calculatorMode,
                    calculator_mode: calcPolicy.calculatorMode,
                    lockState,
                    delivered_questions: deliveredQuestions,
                    selected_answers: mergedAnswers,
                    saved_answers: mergedAnswers
                };
                isResumed = true;
            }
        }

        // Create new active session or update workstation IP on active session (skip SQLite write when resuming a sidecar retake)
        if (activeSessionObj && activeSessionObj.is_retake) {
            sessionId = activeSessionObj.session_id;
            isResumed = true;
            console.log(`🔑 [Retake Session Resumed] Student ID ${student.id} (${studentRegNumber}) resumed ${sessionId} from IP ${clientIp}`);
        } else if (existingSession && existingSession.status === 'active' && existingSession.is_locked === 0) {
            sessionId = existingSession.id;
            isResumed = true;
            const updateSessionSql = `
                UPDATE exam_sessions 
                SET workstation_ip = ?, login_time = CURRENT_TIMESTAMP 
                WHERE id = ?
            `;
            await dbRun(updateSessionSql, [clientIp, sessionId]);
            console.log(`🔑 [Session Resumed] Student ID ${student.id} (${student.registration_no || student.reg_number}) resumed Session #${sessionId} from IP ${clientIp}`);
        } else if (activeSessionObj && activeSessionObj.session_id) {
            sessionId = activeSessionObj.session_id;
            isResumed = true;
            console.log(`🔑 [Session Resumed] Student ID ${student.id} (${student.registration_no || student.reg_number}) resumed In-Progress Session #${sessionId} from IP ${clientIp}`);
        } else {
            const insertSessionSql = `
                INSERT INTO exam_sessions (student_id, workstation_ip, login_time, status, is_locked, term_id, session, term, assessment_slot)
                VALUES (?, ?, CURRENT_TIMESTAMP, 'active', 0, ?, ?, ?, NULL)
            `;
            const result = await dbRun(insertSessionSql, [student.id, clientIp, termCtx.termId || student.academic_term_id || null, termCtx.session, termCtx.term]);
            sessionId = result.lastID;
            console.log(`🔑 [New Session Created] Student ID ${student.id} (${student.registration_no || student.reg_number}) started Session #${sessionId} [${termCtx.session} ${termCtx.term}] from IP ${clientIp}`);
        }

        // Record student login on workstation registry
        try {
            workstationManager.recordLogin(req, {
                student_name: student.first_name ? `${student.surname}, ${student.first_name}` : student.surname,
                student_reg: student.registration_no || student.reg_number,
                session_id: sessionId,
                class_tier: student.class,
                subject: (student.assigned_subject || '').split(/[,;]/)[0]?.trim() || 'General'
            });
        } catch (_) {}

        // Step g: Return success response with student metadata, active term/session, session_id, and saved_answers map
        return res.status(200).json({
            success: true,
            status: isResumed ? "RESUMED" : "NEW",
            is_resumed: isResumed,
            message: isResumed ? "Session resumed successfully." : "Login successful",
            session: termCtx.session,
            term: termCtx.term,
            academic_session: termCtx.session,
            academic_term: termCtx.term,
            student: {
                id: student.id,
                regNo: student.registration_no || student.reg_number,
                reg_number: student.registration_no || student.reg_number,
                registration_no: student.registration_no || student.reg_number,
                name: student.first_name ? `${student.surname}, ${student.first_name}` : student.surname,
                surname: student.surname,
                first_name: student.first_name || '',
                class: student.class,
                class_id: student.class_id || null,
                academic_term_id: termCtx.termId || student.academic_term_id || null,
                session: termCtx.session,
                term: termCtx.term,
                assigned_subject: student.assigned_subject
            },
            session_id: sessionId,
            has_active_session: activeSessionObj !== null,
            active_session: activeSessionObj,
            saved_answers: activeSessionObj ? activeSessionObj.saved_answers : answersMap
        });

    } catch (error) {
        console.error('❌ [Login Route Error]:', error);
        return res.status(500).json({
            success: false,
            field: "general",
            message: "Server connection error. Please notify the invigilator."
        });
    }
};

router.post('/login', handleStudentLogin);
router.post('/student/login', handleStudentLogin);
router.post('/auth/student-login', handleStudentLogin);
router.post('/auth/login', handleStudentLogin);

const handleStudentLogout = (req, res) => {
    try {
        workstationManager.recordLogout(req);
        return res.status(200).json({
            success: true,
            message: "Workstation cleared and ready for next batch."
        });
    } catch (err) {
        return res.status(200).json({ success: true, message: "Logged out." });
    }
};

router.post('/student/logout', handleStudentLogout);
router.post('/auth/logout', handleStudentLogout);
router.post('/logout', handleStudentLogout);

/**
 * POST /api/student/verify-session
 * 
 * Verifies if a stored student session token (student_id + session_id) is valid, active, and unlocked.
 */
router.post('/student/verify-session', async (req, res, next) => {
    try {
        const { student_id, session_id } = req.body;

        if (!student_id || !session_id) {
            return res.status(400).json({
                success: false,
                valid: false,
                message: "student_id and session_id are required for verification."
            });
        }

        // Verify student exists
        const student = await dbGet(`SELECT id, reg_number, surname, first_name, class FROM students WHERE id = ?`, [student_id]);
        if (!student) {
            return res.status(401).json({
                success: false,
                valid: false,
                message: "Student candidate record not found."
            });
        }

        // Verify session status
        const session = await dbGet(`SELECT id, status, is_locked FROM exam_sessions WHERE id = ? AND student_id = ?`, [session_id, student_id]);

        if (!session) {
            return res.status(401).json({
                success: false,
                valid: false,
                message: "Exam session not found or invalidated."
            });
        }

        if (session.status === 'submitted' || session.is_locked === 1) {
            return res.status(401).json({
                success: false,
                valid: false,
                message: session.status === 'submitted'
                    ? "Exam session has already been completed and submitted."
                    : "Exam session has been locked by administrator."
            });
        }

        return res.status(200).json({
            success: true,
            valid: true,
            message: "Session is active and valid",
            student: student
        });
    } catch (error) {
        console.error('❌ [Verify Session Route Error]:', error);
        next(error);
    }
});

/**
 * Fetch all active assessment configurations for a student's class tier, session, and term,
 * enriched with per-subject student session / submission status.
 */
async function fetchActiveExamsForStudent({ studentId, regNumber = '', studentClass, session, term }) {
    const termCtx = await resolveTermContext(dbGet, { session, term });
    const currentSession = termCtx.session;
    const currentTerm = termCtx.term;
    const currentTermId = termCtx.termId;

    let resolvedRegNumber = String(regNumber || '').trim().toUpperCase();
    if (!resolvedRegNumber && studentId) {
        const stuRow = await dbGet(`SELECT COALESCE(registration_no, reg_number) AS reg_number FROM students WHERE id = ?`, [studentId]);
        if (stuRow?.reg_number) resolvedRegNumber = String(stuRow.reg_number).trim().toUpperCase();
    }

    const classVars = getClassVariations(studentClass);
    const classPlaceholders = classVars.map(() => 'LOWER(TRIM(ac.class)) = LOWER(TRIM(?))').join(' OR ');

    // Strict SQL Query checking is_active = 1, session, term, class, and bank question count > 0.
    // Does NOT filter out submitted papers so the student dashboard displays full multi-subject status.
    const sql = `
        SELECT 
            ac.id AS config_id,
            ac.id,
            ac.session,
            ac.term,
            ac.class,
            ac.subject,
            ac.subject AS name,
            ac.assessment_slot,
            ac.assessment_slot AS slot,
            ac.assessment_title,
            ac.duration_minutes,
            ac.preset_mode,
            COALESCE(ac.custom_count, 30) AS custom_count,
            1 AS is_active,
            COUNT(q.id) AS question_count
        FROM assessment_configs ac
        LEFT JOIN questions q ON (
            (LOWER(TRIM(q.class)) = LOWER(TRIM(ac.class)) OR (ac.class IS NULL OR TRIM(ac.class) = '') OR (q.class IS NULL OR TRIM(q.class) = ''))
            AND LOWER(TRIM(q.subject)) = LOWER(TRIM(ac.subject))
            AND (LOWER(TRIM(q.assessment_slot)) = LOWER(TRIM(ac.assessment_slot)) 
                 OR (LOWER(TRIM(q.assessment_slot)) = 'examination' AND LOWER(TRIM(ac.assessment_slot)) = 'terminal_exam')
                 OR (LOWER(TRIM(q.assessment_slot)) = 'custom_assessment' AND LOWER(TRIM(ac.assessment_slot)) = 'custom_exam'))
            AND LOWER(TRIM(q.session)) = LOWER(TRIM(ac.session))
            AND LOWER(TRIM(q.term)) = LOWER(TRIM(ac.term))
        )
        WHERE (${classPlaceholders ? '(' + classPlaceholders + ' OR ac.class IS NULL OR TRIM(ac.class) = \'\')' : '(ac.class IS NULL OR TRIM(ac.class) = \'\')'})
          AND LOWER(TRIM(ac.session)) = LOWER(TRIM(?))
          AND LOWER(TRIM(ac.term)) = LOWER(TRIM(?))
          AND ac.is_active = 1
        GROUP BY ac.id
        HAVING COUNT(q.id) > 0
        ORDER BY ac.subject ASC
    `;

    const queryParams = [...classVars, currentSession, currentTerm];
    const rawRows = await dbAll(sql, queryParams);
    const rows = (rawRows || []).filter(r => (Number(r.question_count) || 0) > 0);

    // Fetch student's session history strictly scoped to current (session, term) across both session tables
    let studentExamSessions = [];
    let legacyExamSessions = [];

    if (studentId) {
        const [rawSesRows, legRows] = await Promise.all([
            dbAll(
                `SELECT *, LOWER(TRIM(subject_name)) AS subject
                 FROM student_exam_sessions 
                 WHERE student_id = ?`,
                [studentId]
            ),
            dbAll(
                `SELECT id, LOWER(TRIM(subject)) AS subject, assessment_slot, status, is_locked, score, login_time 
                 FROM exam_sessions 
                 WHERE student_id = ?
                   AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?))
                   AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))`,
                [studentId, currentSession, currentTerm]
            )
        ]);
        studentExamSessions = await filterStudentExamSessionsByTerm(dbAll, rawSesRows || [], {
            session: currentSession,
            term: currentTerm,
            termId: currentTermId
        });
        legacyExamSessions = legRows || [];
    }

    const normSlot = (s) => {
        if (!s) return 'midterm_ca';
        const l = String(s).trim().toLowerCase();
        if (l === 'terminal_exam' || l === 'terminal' || l === 'exam') return 'examination';
        if (l === 'custom_exam' || l === 'custom') return 'custom_assessment';
        return l;
    };

    const now = new Date().getTime();

    return (rows || []).map(row => {
        const subLower = (row.subject || '').trim().toLowerCase();
        const rowSlot = normSlot(row.assessment_slot);

        // 1. Check for submitted / completed sessions (strict slot isolation across all 4 slots)
        const submittedSES = studentExamSessions.find(s => s.subject === subLower && (s.status === 'SUBMITTED' || s.status === 'COMPLETED') && (!s.assessment_slot || normSlot(s.assessment_slot) === rowSlot));
        const submittedLegacy = legacyExamSessions.find(s => s.subject === subLower && (s.status === 'submitted' || s.is_locked === 1) && (!s.assessment_slot || normSlot(s.assessment_slot) === rowSlot));
        let isSubmitted = !!(submittedSES || submittedLegacy);

        // 1b. Check Zero-DB examRetakeService for pending 2nd+ sitting permission / active retake session / completed sittings
        const retakeRec = resolvedRegNumber
            ? examRetakeService.getRecord({
                session: row.session || currentSession,
                term: row.term || currentTerm,
                subject: row.subject,
                assessmentSlot: row.assessment_slot || 'welcome_test',
                regNumber: resolvedRegNumber
            })
            : null;
        const activeRetake = retakeRec && retakeRec.activeRetakeSession ? retakeRec.activeRetakeSession : null;
        const retakePermitted = Boolean(retakeRec && retakeRec.retakeAllowed);

        if (retakePermitted || activeRetake) {
            isSubmitted = false;
        }

        // 2. Check for active in-progress sessions (if not submitted)
        let activeSessionId = null;
        let isInProgress = false;

        if (activeRetake) {
            isInProgress = true;
            activeSessionId = activeRetake.retakeSessionId;
        } else if (!isSubmitted && !retakePermitted) {
            const inProgressSES = studentExamSessions.find(s => {
                if (s.subject !== subLower || s.status !== 'IN_PROGRESS') return false;
                if (s.assessment_slot && normSlot(s.assessment_slot) !== rowSlot) return false;
                if (!s.expires_at) return true;
                return new Date(s.expires_at).getTime() > now;
            });

            const inProgressLegacy = legacyExamSessions.find(s => s.subject === subLower && (normSlot(s.assessment_slot) === rowSlot || !s.assessment_slot) && s.status === 'active' && s.is_locked === 0);

            if (inProgressSES) {
                isInProgress = true;
                activeSessionId = inProgressSES.session_id;
            } else if (inProgressLegacy) {
                isInProgress = true;
                activeSessionId = inProgressLegacy.id;
            }
        }

        const status = isSubmitted ? 'SUBMITTED' : (isInProgress ? 'IN_PROGRESS' : 'AVAILABLE');
        const canStart = !isSubmitted;
        const isRetakeMode = Boolean(retakePermitted || activeRetake);
        const sittingNumber = activeRetake
            ? Number(activeRetake.sittingNumber || 2)
            : (retakePermitted ? ((retakeRec?.sittings?.length || 1) + 1) : Math.max(1, retakeRec?.sittings?.length || 1));

        let score = null;
        let submittedAt = null;
        if (isSubmitted) {
            const dbScore = submittedSES?.score ?? submittedLegacy?.score ?? null;
            if (retakeRec && retakeRec.sittings && retakeRec.sittings.length > 0) {
                const effPolicy = examRetakeService.resolveEffectivePolicy(retakeRec, row.class || studentClass);
                const off = examRetakeService.computeOfficialResult(retakeRec.sittings, effPolicy);
                score = off ? off.officialScore : dbScore;
            } else {
                score = dbScore;
            }
            submittedAt = submittedSES?.started_at || submittedLegacy?.login_time || null;
        }

        const actualCount = Number(row.question_count) || 0;
        const targetDeliveryCount = (row.custom_count && parseInt(row.custom_count, 10) > 0)
            ? Math.min(parseInt(row.custom_count, 10), actualCount)
            : actualCount;

        const calcPolicy = calculatorPolicyService.getPolicy({
            session: row.session,
            term: row.term,
            className: row.class || studentClass,
            subject: row.subject,
            assessmentType: row.assessment_slot || 'welcome_test'
        });

        return {
            id: row.config_id || row.id,
            config_id: row.config_id || row.id,
            session: row.session,
            term: row.term,
            academic_session: row.session,
            class: row.class || studentClass,
            class_tier: row.class || studentClass,
            subject: row.subject,
            name: row.subject,
            slot_name: row.assessment_slot || 'Standard Assessment',
            assessment_slot: row.assessment_slot || 'welcome_test',
            slot: row.assessment_slot || 'welcome_test',
            assessment_title: row.assessment_title || `${row.subject} - ${row.assessment_slot || 'Standard Assessment'}`,
            duration_minutes: Number(row.duration_minutes) > 0 ? Number(row.duration_minutes) : 15,
            duration: Number(row.duration_minutes) > 0 ? Number(row.duration_minutes) : 15,
            preset_mode: row.preset_mode || 'ca_test',
            calculatorMode: calcPolicy.calculatorMode,
            calculator_mode: calcPolicy.calculatorMode,
            questions_count: targetDeliveryCount,
            question_count: targetDeliveryCount,
            total_questions: actualCount,
            actual_question_count: actualCount,
            custom_count: (row.custom_count && parseInt(row.custom_count, 10) > 0) ? parseInt(row.custom_count, 10) : 30,
            is_active: 1,
            isActive: true,
            status: status,
            canStart: canStart,
            isSubmitted: isSubmitted,
            is_submitted: isSubmitted,
            hasActiveSession: isInProgress,
            has_active_session: isInProgress,
            sessionStatus: isInProgress ? 'IN_PROGRESS' : (isSubmitted ? 'SUBMITTED' : null),
            session_status: isInProgress ? 'in_progress' : (isSubmitted ? 'submitted' : null),
            sessionId: activeSessionId,
            session_id: activeSessionId,
            score: score,
            submitted_at: submittedAt,
            isRetake: isRetakeMode,
            is_retake: isRetakeMode,
            retakeAllowed: retakePermitted,
            sittingNumber: sittingNumber,
            sitting_number: sittingNumber,
            hasRetakeHistory: Boolean(retakeRec && retakeRec.sittings && retakeRec.sittings.length > 1),
            message: isSubmitted 
                ? 'Examination Completed & Submitted' 
                : (isInProgress
                    ? (isRetakeMode ? `2nd Sitting (Sitting #${sittingNumber}) active. Tap Resume to continue.` : 'Exam session active. Tap Resume to continue.')
                    : (isRetakeMode ? `Sitting #${sittingNumber} Retake Approved — Ready to Start` : 'Ready to Start'))
        };
    });
}

/**
 * GET /api/student/:student_id/dashboard
 * 
 * Retrieves student profile metadata and assigned exam papers with normalized statuses.
 */
router.get('/student/:student_id/dashboard', async (req, res, next) => {
    try {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        const { student_id } = req.params;

        const studentSql = `SELECT id, reg_number, surname, first_name, class, assigned_subject FROM students WHERE id = ?`;
        const student = await dbGet(studentSql, [student_id]);

        if (!student) {
            return res.status(404).json({ success: false, message: "Student not found." });
        }

        const formattedSubjects = await fetchActiveExamsForStudent({
            studentId: student.id,
            regNumber: student.reg_number,
            studentClass: student.class,
            session: req.query.session,
            term: req.query.term
        });

        return res.status(200).json({
            success: true,
            student: {
                id: student.id,
                reg_number: student.reg_number,
                surname: student.surname,
                first_name: student.first_name || '',
                class: student.class,
                assigned_subject: student.assigned_subject
            },
            subjects: formattedSubjects,
            papers: formattedSubjects,
            activeExams: formattedSubjects
        });

    } catch (error) {
        console.error('❌ [Student Dashboard Route Error]:', error);
        next(error);
    }
});

let lastResetDateStr = '';
let hasResetAt5PM = false;

/**
 * Daily Auto-Reset / Time-Bound Expiration Helper
 * Checks if current local server time is past 17:00 (5:00 PM).
 * If past 5:00 PM or on a new day, auto-resets all active exams back to is_active = 0 (INACTIVE) ONCE per cutoff.
 */
async function checkDailyAutoReset() {
    try {
        const now = new Date();
        const currentDateStr = now.toISOString().split('T')[0];
        const currentHour = now.getHours();

        // Reset tracking flag on a new calendar day
        if (lastResetDateStr !== currentDateStr) {
            lastResetDateStr = currentDateStr;
            hasResetAt5PM = false;
        }

        // Trigger auto-reset ONCE when 17:00 (5:00 PM) cutoff is reached for the day
        if (currentHour >= 17 && !hasResetAt5PM) {
            hasResetAt5PM = true;
            await dbRun(`UPDATE exam_configs SET is_active = 0`);
            await dbRun(`UPDATE subjects SET is_active = 0`);
            await dbRun(`UPDATE assessment_configs SET is_active = 0`);
            console.log(`⏰ [Daily Auto-Reset] Active exams auto-reset to INACTIVE (5:00 PM cutoff trigger).`);
        }
    } catch (err) {
        console.warn('⚠️ [Auto-Reset Check Warning]:', err.message);
    }
}

// --------------------------------------------------------------------------
// GET /api/student/assigned-exams
// GET /api/student/assigned-papers (Alias)
// GET /api/student/assigned-subjects (Alias)
// Strict Active & Uncompleted Filtering Logic:
// 1. Session, term, class match & is_active = 1
// 2. Questions in bank > 0
// 3. Excludes completed / submitted exams
// --------------------------------------------------------------------------
const handleGetAssignedPapers = async (req, res, next) => {
    try {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');

        const studentId = req.query.student_id || req.query.studentId || (req.student && (req.student.studentId || req.student.id));
        const regNo = req.query.registration_no || req.query.reg_number;
        const queryClass = req.query.class || req.query.classId || req.query.class_name;
        const querySession = req.query.session;
        const queryTerm = req.query.term;

        if (!studentId && !regNo && !queryClass) {
            return res.status(400).json({ success: false, message: "student_id, registration_no, or class required." });
        }

        let student = null;
        if (studentId) {
            student = await dbGet(`SELECT * FROM students WHERE id = ?`, [studentId]);
        } else if (regNo) {
            student = await dbGet(`SELECT * FROM students WHERE LOWER(registration_no) = LOWER(?) OR LOWER(reg_number) = LOWER(?)`, [regNo.trim(), regNo.trim()]);
        }

        const studentClass = (student ? student.class : queryClass) || '';
        const currentStudentId = student ? student.id : (studentId || null);

        let session = querySession;
        let term = queryTerm;
        if (!session || !term) {
            const currentTermRec = await dbGet(`SELECT session, name FROM academic_terms WHERE is_current = 1 LIMIT 1`);
            if (currentTermRec) {
                if (!session) session = currentTermRec.session;
                if (!term) term = currentTermRec.name;
            }
        }
        if (!session) session = '2026/2027';
        if (!term) term = '1st Term';

        const activeExams = await fetchActiveExamsForStudent({
            studentId: currentStudentId,
            regNumber: (student ? (student.registration_no || student.reg_number) : regNo) || '',
            studentClass: studentClass,
            session: session,
            term: term
        });

        return res.status(200).json({
            success: true,
            student_id: currentStudentId,
            class: studentClass,
            session: session,
            term: term,
            activeExams: activeExams,
            exams: activeExams,
            data: activeExams,
            papers: activeExams,
            subjects: activeExams
        });

    } catch (error) {
        console.error('❌ [Get Assigned Exams Error]:', error);
        next(error);
    }
};

router.get('/student/assigned-exams', handleGetAssignedPapers);
router.get('/student/assigned-papers', handleGetAssignedPapers);
router.get('/student/assigned-subjects', handleGetAssignedPapers);
router.get('/assigned-exams', handleGetAssignedPapers);
router.get('/assigned-papers', handleGetAssignedPapers);

/**
 * POST /api/student/start-exam
 * Validates candidate session request for a specific (student_id, subject) tuple.
 * Blocks start request if candidate has already submitted this specific subject.
 */
router.post('/student/start-exam', async (req, res, next) => {
    try {
        const { student_id, studentId, reg_number, regNumber, subject, subject_name, assessment_slot, assessmentSlot, slot, session, term } = req.body;
        const targetStudentId = student_id || studentId;
        const targetSubject = String(subject || subject_name || '').trim();

        if (!targetStudentId || !targetSubject) {
            return res.status(400).json({
                success: false,
                message: "student_id and subject are required to start examination."
            });
        }

        const canonicalSubject = normalizeSubjectName(targetSubject);
        const normSubLower = canonicalSubject.toLowerCase();
        const targetSlot = examRetakeService.normalizeSlot(assessment_slot || assessmentSlot || slot, true);

        let targetReg = String(reg_number || regNumber || '').trim().toUpperCase();
        if (!targetReg && targetStudentId) {
            const stu = await dbGet(`SELECT COALESCE(registration_no, reg_number) AS reg_number FROM students WHERE id = ?`, [targetStudentId]);
            if (stu?.reg_number) targetReg = String(stu.reg_number).trim().toUpperCase();
        }
        const startTermCtx = await resolveTermContext(dbGet, { session, term });
        const targetSession = startTermCtx.session;
        const targetTerm = startTermCtx.term;

        const retakeRec = (targetReg && targetSlot)
            ? examRetakeService.getRecord({
                session: targetSession,
                term: targetTerm,
                subject: canonicalSubject,
                assessmentSlot: targetSlot,
                regNumber: targetReg
            })
            : null;
        const retakePermittedOrActive = Boolean(retakeRec && (retakeRec.retakeAllowed || retakeRec.activeRetakeSession));

        if (!retakePermittedOrActive) {
            const slotFilterSql = targetSlot
                ? ` AND (assessment_slot IS NULL OR LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment'))`
                : '';
            const slotParams = targetSlot ? [targetSlot, targetSlot, targetSlot] : [];

            const [rawSesSubm, legacySubm] = await Promise.all([
                dbAll(
                    `SELECT * FROM student_exam_sessions WHERE student_id = ? AND (LOWER(subject_name) = ? OR LOWER(subject_name) = ?) AND status = 'SUBMITTED'${slotFilterSql}`,
                    [targetStudentId, normSubLower, targetSubject.toLowerCase(), ...slotParams]
                ),
                dbGet(
                    `SELECT id FROM exam_sessions WHERE student_id = ? AND (LOWER(subject) = ? OR LOWER(subject) = ?) AND (status = 'submitted' OR is_locked = 1)
                       AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?))
                       AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))${slotFilterSql}`,
                    [targetStudentId, normSubLower, targetSubject.toLowerCase(), targetSession, targetTerm, ...slotParams]
                )
            ]);
            const termSesSubm = await filterStudentExamSessionsByTerm(dbAll, rawSesSubm || [], startTermCtx);

            if (termSesSubm.length > 0 || legacySubm) {
                return res.status(403).json({
                    success: false,
                    message: `You have already submitted the examination for this specific subject (${canonicalSubject}) in ${targetTerm}.`
                });
            }
        }

        // Strict check: Question bank count > 0 for this subject in active/requested term
        const qCount = await dbGet(
            `SELECT COUNT(*) as cnt FROM questions
             WHERE (LOWER(subject) = ? OR LOWER(subject) = ?)
               AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?))
               AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))`,
            [normSubLower, targetSubject.toLowerCase(), targetSession, targetTerm]
        );
        if (!qCount || qCount.cnt <= 0) {
            return res.status(400).json({
                success: false,
                message: `No questions have been configured or uploaded for "${canonicalSubject}". Please notify your invigilator.`
            });
        }

        return res.status(200).json({
            success: true,
            message: `Subject "${canonicalSubject}" session validated and ready to start.`
        });

    } catch (error) {
        console.error('❌ [Start Exam Error]:', error);
        next(error);
    }
});

/**
 * GET /api/student/stream-subjects
 * Returns stream-isolated subject list for a logged in student.
 */
router.get('/student/stream-subjects', async (req, res, next) => {
    try {
        const studentId = req.query.student_id || req.query.studentId;
        const regNo = req.query.registration_no || req.query.reg_number;
        const className = req.query.class || req.query.class_name;

        let targetClass = className;
        if (!targetClass && (studentId || regNo)) {
            let student;
            if (studentId) {
                student = await dbGet(`SELECT * FROM students WHERE id = ?`, [studentId]);
            } else if (regNo) {
                student = await dbGet(`SELECT * FROM students WHERE LOWER(registration_no) = LOWER(?) OR LOWER(reg_number) = LOWER(?)`, [regNo.trim(), regNo.trim()]);
            }
            if (student) targetClass = student.class;
        }

        let subjectsList = [];
        if (targetClass) {
            const mapped = await dbAll(
                `SELECT subject_name FROM class_subjects WHERE LOWER(class_name) = LOWER(?) ORDER BY id ASC`,
                [String(targetClass).trim()]
            );
            if (mapped && mapped.length > 0) {
                subjectsList = mapped.map(m => m.subject_name);
            }
        }

        if (subjectsList.length === 0) {
            const activeSubjects = await dbAll(`SELECT name FROM subjects WHERE is_active = 1 ORDER BY name ASC`);
            subjectsList = activeSubjects.map(s => s.name);
        }

        return res.status(200).json({
            success: true,
            class: targetClass || 'ALL',
            count: subjectsList.length,
            subjects: subjectsList
        });

    } catch (error) {
        console.error('❌ [Get Student Assigned Subjects Error]:', error);
        next(error);
    }
});

/**
 * POST /api/student/session-heartbeat
 * Real-time Workstation Heartbeat Telemetry Endpoint.
 * Transmits live candidate progress, current index, remaining seconds, and last_heartbeat timestamp.
 */
router.post('/student/session-heartbeat', async (req, res, next) => {
    try {
        const {
            regNumber,
            registration_no,
            studentId,
            student_id,
            subjectId,
            subject_id,
            subjectName,
            subject,
            classId,
            class_id,
            currentQuestionIndex,
            current_question_index,
            answeredCount,
            answered_count,
            totalQuestions,
            total_questions,
            remainingSeconds,
            remaining_seconds,
            status
        } = req.body;

        const regNo = regNumber || registration_no;
        const stId = studentId || student_id;
        const subName = subjectName || subject;

        let student;
        if (regNo) {
            student = await dbGet(`SELECT * FROM students WHERE LOWER(registration_no) = LOWER(?) OR LOWER(reg_number) = LOWER(?)`, [String(regNo).trim(), String(regNo).trim()]);
        } else if (stId) {
            student = await dbGet(`SELECT * FROM students WHERE id = ?`, [stId]);
        }

        if (!student) {
            return res.status(404).json({ success: false, message: 'Candidate student record not found for heartbeat.' });
        }

        const currIdx = currentQuestionIndex !== undefined ? currentQuestionIndex : (current_question_index || 0);
        const remSecs = remainingSeconds !== undefined ? remainingSeconds : (remaining_seconds || 0);
        const activeStatus = status || 'LIVE';

        const hbIncomingSessionId = req.body?.session_id || req.body?.sessionId || null;
        const hbTermCtx = await resolveTermContext(dbGet, {
            session: req.body?.session || null,
            term: req.body?.term || null
        });

        if (hbIncomingSessionId && !examRetakeService.isRetakeSessionId(hbIncomingSessionId)) {
            await dbRun(
                `UPDATE student_exam_sessions
                 SET last_heartbeat = CURRENT_TIMESTAMP,
                     current_question_index = ?,
                     remaining_seconds = ?,
                     status = CASE WHEN status = 'SUBMITTED' THEN 'SUBMITTED' ELSE 'IN_PROGRESS' END
                 WHERE session_id = ? AND student_id = ? AND status != 'SUBMITTED'`,
                [currIdx, remSecs, hbIncomingSessionId, student.id]
            );
        } else if (!examRetakeService.isRetakeSessionId(hbIncomingSessionId)) {
            const candidateSes = subName
                ? await dbAll(
                    `SELECT * FROM student_exam_sessions WHERE student_id = ? AND LOWER(subject_name) = LOWER(?) AND status != 'SUBMITTED' ORDER BY session_id DESC`,
                    [student.id, String(subName).trim()]
                )
                : await dbAll(
                    `SELECT * FROM student_exam_sessions WHERE student_id = ? AND status = 'IN_PROGRESS' ORDER BY session_id DESC`,
                    [student.id]
                );
            const termMatchingSes = await filterStudentExamSessionsByTerm(dbAll, candidateSes || [], hbTermCtx);
            if (termMatchingSes.length > 0) {
                const targetIds = termMatchingSes.map(r => r.session_id);
                const ph = targetIds.map(() => '?').join(',');
                await dbRun(
                    `UPDATE student_exam_sessions
                     SET last_heartbeat = CURRENT_TIMESTAMP,
                         current_question_index = ?,
                         remaining_seconds = ?,
                         status = CASE WHEN status = 'SUBMITTED' THEN 'SUBMITTED' ELSE 'IN_PROGRESS' END
                     WHERE session_id IN (${ph})`,
                    [currIdx, remSecs, ...targetIds]
                );
            }
        }

        // Record heartbeat in workstation manager
        let node = null;
        try {
            node = workstationManager.recordHeartbeat(req, {
                student_name: student.first_name ? `${student.surname}, ${student.first_name}` : student.surname,
                student_reg: student.registration_no || student.reg_number,
                session_id: req.body?.session_id || req.body?.sessionId,
                class_tier: student.class,
                subject: subName || student.assigned_subject,
                current_question: currIdx,
                total_questions: totalQuestions || total_questions || 0,
                answered_count: answeredCount || answered_count || 0,
                time_remaining: remSecs,
                status: req.body?.is_blurred ? 'FLAGGED' : (activeStatus === 'SUBMITTED' ? 'SUBMITTED' : 'IN_PROGRESS'),
                is_blurred: Boolean(req.body?.is_blurred)
            });
        } catch (_) {}

        const lockState = workstationLockStore.getLockState({
            nodeId: node?.node_id,
            ip: node?.ip || workstationManager.extractClientIp(req),
            studentReg: student.registration_no || student.reg_number,
            sessionId: req.body?.session_id || req.body?.sessionId || node?.session_id
        });

        // Resolve live calculatorMode fresh from calculatorPolicyService on every heartbeat
        const incomingSessionId = req.body?.session_id || req.body?.sessionId || node?.session_id || null;
        let calcSession = req.body?.session ? String(req.body.session).trim() : null;
        let calcTerm = req.body?.term ? String(req.body.term).trim() : null;
        let calcSlot = req.body?.assessment_slot || req.body?.assessmentSlot || req.body?.slot || node?.slot || null;
        let calcSubject = subName || node?.subject || student.assigned_subject || '';

        if (incomingSessionId && examRetakeService.isRetakeSessionId(incomingSessionId)) {
            const retakeRec = examRetakeService.getRecordByRetakeSessionId(incomingSessionId);
            if (retakeRec) {
                calcSession = calcSession || retakeRec.session;
                calcTerm = calcTerm || retakeRec.term;
                calcSlot = calcSlot || retakeRec.assessmentSlot;
                calcSubject = calcSubject || retakeRec.subject;
            }
        }

        if (!calcSlot && student.id) {
            const activeSesSlot = await dbGet(
                `SELECT assessment_slot, subject_name FROM student_exam_sessions WHERE student_id = ? AND status = 'IN_PROGRESS' ORDER BY session_id DESC LIMIT 1`,
                [student.id]
            );
            if (activeSesSlot) {
                if (!calcSlot && activeSesSlot.assessment_slot) calcSlot = activeSesSlot.assessment_slot;
                if (!calcSubject && activeSesSlot.subject_name) calcSubject = activeSesSlot.subject_name;
            }
        }

        if (!calcSession || !calcTerm) {
            const activeTermRow = await dbGet(`SELECT session, name FROM academic_terms WHERE is_current = 1 ORDER BY id DESC LIMIT 1`);
            calcSession = calcSession || activeTermRow?.session || '2026/2027';
            calcTerm = calcTerm || activeTermRow?.name || '1st Term';
        }

        const liveCalcPolicy = calculatorPolicyService.getPolicy({
            session: calcSession,
            term: calcTerm,
            className: student.class || req.body?.class || req.body?.className || req.body?.classId || node?.class_tier || 'ALL',
            subject: String(calcSubject || '').split(/[,;]/)[0]?.trim() || '',
            assessmentType: calcSlot || 'midterm_ca'
        });

        return res.status(200).json({
            success: true,
            message: 'Heartbeat recorded successfully.',
            timestamp: new Date().toISOString(),
            status: activeStatus,
            node_id: node?.node_id || null,
            lockState,
            calculatorMode: liveCalcPolicy.calculatorMode,
            calculator_mode: liveCalcPolicy.calculatorMode
        });

    } catch (error) {
        console.error('❌ [Session Heartbeat Error]:', error);
        next(error);
    }
});

module.exports = router;
