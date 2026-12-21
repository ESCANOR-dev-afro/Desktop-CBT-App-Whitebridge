import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Clock, Bookmark, ChevronLeft, ChevronRight, Calculator, Send, CheckCircle2, AlertTriangle, X, Image as ImageIcon, ZoomIn, LogOut, BookOpen, RefreshCw, Lock, ShieldAlert } from 'lucide-react';
import QuestionPalette from './QuestionPalette';
import CalculatorModal from './CalculatorModal';
import SubmitModal from './SubmitModal';
import MathRenderer from './MathRenderer';
import PassageDrawer from './PassageDrawer';
import { autosaveAnswer, submitExam } from '../api';
import storageService from '../services/storageService';
import heartbeatService from '../services/heartbeatService';
import autosaveQueueService from '../services/autosaveQueueService';

export default function ExamScreen({
  student,
  subject,
  sessionId,
  assessmentSlot = 'welcome_test',
  academicSession = '2026/2027',
  academicTerm = '1st Term',
  configId = null,
  calculatorMode = 'basic',
  onCalculatorModeChange = null,
  initialLockState = null,
  isRetake = false,
  sittingNumber = 1,
  questions,
  durationSeconds: initialDurationSeconds,
  initialAnswers = {},
  initialFlagged = {},
  initialCurrentIndex = 0,
  onExamComplete,
}) {
  const regNo = student?.reg_number || student?.registration_no || 'CANDIDATE';
  const normalizeCalcModeValue = (rawMode) => {
    const clean = String(rawMode || '').trim().toLowerCase();
    return ['none', 'basic', 'scientific'].includes(clean) ? clean : 'basic';
  };
  const [activeCalculatorMode, setActiveCalculatorMode] = useState(() => normalizeCalcModeValue(calculatorMode));

  useEffect(() => {
    setActiveCalculatorMode(normalizeCalcModeValue(calculatorMode));
  }, [calculatorMode]);
  
  // Hydrate initial state with storageService fallback for 100% crash recovery & server session resumption
  const cachedAnswers = storageService.getAnswers(regNo, subject);
  const cachedFlagged = storageService.getFlagged(regNo, subject);
  const effectiveAnswers = { ...cachedAnswers, ...initialAnswers };

  const [answers, setAnswers] = useState(effectiveAnswers);
  const [flagged, setFlagged] = useState({ ...cachedFlagged, ...initialFlagged });
  const [currentIndex, setCurrentIndex] = useState(() => {
    if (initialCurrentIndex !== undefined && initialCurrentIndex > 0) {
      return initialCurrentIndex;
    }
    // Jump directly to the first unanswered question upon session resumption
    if (Array.isArray(questions) && questions.length > 0) {
      const firstUnanswered = questions.findIndex(q => !effectiveAnswers[q.id]);
      if (firstUnanswered !== -1) {
        return firstUnanswered;
      }
    }
    return 0;
  });
  const [timeRemaining, setTimeRemaining] = useState(() => {
    const passedSeconds = Number(initialDurationSeconds);
    if (passedSeconds > 0) return passedSeconds;
    const saved = localStorage.getItem('cbt_time_remaining');
    if (saved) {
      const parsed = Number(saved);
      if (parsed > 0) return parsed;
    }
    return 15 * 60;
  });
  const [isCalculatorOpen, setIsCalculatorOpen] = useState(false);
  const [isSubmitModalOpen, setIsSubmitModalOpen] = useState(false);
  const [isPassageOpen, setIsPassageOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lightboxImage, setLightboxImage] = useState(null);
  const [syncState, setSyncState] = useState({ status: 'SAVED', pendingCount: 0 });
  const [lockState, setLockState] = useState(() => initialLockState || {
    isLocked: false,
    lockedAt: null,
    totalPausedMs: 0,
    lastPauseOffsetMs: 0,
    lockSeq: 0,
    reason: null
  });

  const activeQuestion = questions[currentIndex] || null;
  const totalQuestions = questions.length;
  const isAutoSubmitting = useRef(false);
  const isScreenLocked = Boolean(lockState?.isLocked);
  const isScreenLockedRef = useRef(isScreenLocked);
  isScreenLockedRef.current = isScreenLocked;
  const timeRemainingRef = useRef(timeRemaining);
  timeRemainingRef.current = timeRemaining;
  const lastAppliedLockSeqRef = useRef(Number(initialLockState?.lockSeq) || 0);

  const handleIncomingLockState = useCallback((nextLock) => {
    if (!nextLock || typeof nextLock !== 'object') return;
    const nextLocked = Boolean(nextLock.isLocked);
    const nextSeq = Number(nextLock.lockSeq) || 0;

    let storedFrozen = null;
    try {
      const raw = localStorage.getItem('cbt_lock_frozen_state');
      if (raw) storedFrozen = JSON.parse(raw);
    } catch (_) {}

    if (nextLocked) {
      setIsCalculatorOpen(false);
      setIsSubmitModalOpen(false);
      setIsPassageOpen(false);
      setLightboxImage(null);
      if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }

      if (storedFrozen && nextLock.lockedAt && storedFrozen.lockedAt === nextLock.lockedAt) {
        if (typeof storedFrozen.frozenRemainingSeconds === 'number' && timeRemainingRef.current < storedFrozen.frozenRemainingSeconds) {
          setTimeRemaining(storedFrozen.frozenRemainingSeconds);
        }
      } else {
        const serverDeltaMs = nextLock.serverTime ? nextLock.serverTime - Date.now() : 0;
        const receiptDelayMs = nextLock.lockedAt
          ? Math.max(0, Math.min(10000, (Date.now() + serverDeltaMs) - nextLock.lockedAt))
          : 0;
        const delaySecs = Math.round(receiptDelayMs / 1000);
        const frozenRemaining = timeRemainingRef.current + delaySecs;
        if (delaySecs > 0) {
          setTimeRemaining(frozenRemaining);
        }
        try {
          localStorage.setItem('cbt_lock_frozen_state', JSON.stringify({
            lockedAt: nextLock.lockedAt || Date.now(),
            frozenRemainingSeconds: frozenRemaining
          }));
        } catch (_) {}
      }
    } else if (isScreenLockedRef.current || storedFrozen) {
      if (storedFrozen && typeof storedFrozen.frozenRemainingSeconds === 'number') {
        if (timeRemainingRef.current < storedFrozen.frozenRemainingSeconds) {
          setTimeRemaining(storedFrozen.frozenRemainingSeconds);
        }
      }
      try {
        localStorage.removeItem('cbt_lock_frozen_state');
      } catch (_) {}
    }

    if (nextSeq > lastAppliedLockSeqRef.current) {
      lastAppliedLockSeqRef.current = nextSeq;
    }
    setLockState(nextLock);
  }, []);

  const applyLiveCalculatorMode = useCallback((nextMode) => {
    const clean = String(nextMode || '').trim().toLowerCase();
    if (!['none', 'basic', 'scientific'].includes(clean)) return;
    setActiveCalculatorMode((prev) => (prev === clean ? prev : clean));
    try {
      localStorage.setItem('cbt_calculator_mode', clean);
    } catch (_) {}
    if (clean === 'none') {
      setIsCalculatorOpen(false);
    }
    if (typeof onCalculatorModeChange === 'function') {
      onCalculatorModeChange(clean);
    }
  }, [onCalculatorModeChange]);

  const handleCalculatorPolicySseUpdate = useCallback((policyEvent) => {
    if (!policyEvent || typeof policyEvent !== 'object') return;

    const normSub = (s) => {
      const l = String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
      if (l === 'english' || l === 'eng' || l === 'english language') return 'english language';
      if (l === 'math' || l === 'maths' || l === 'mathematics') return 'mathematics';
      if (l === 'phe' || l === 'p.h.e' || l === 'physical and health education' || l === 'physical & health education' || l === 'physical health education') return 'phe';
      if (l === 'comp sci' || l === 'computer' || l === 'computer science' || l === 'computer studies') return 'computer studies';
      if (l === 'agric' || l === 'agriculture' || l === 'agricultural science') return 'agricultural science';
      if (l === 'sos' || l === 'social studies') return 'social studies';
      if (l === 'crs' || l === 'christian religious studies' || l === 'crk' || l === 'crs/irs') return 'crs';
      if (l === 'irs' || l === 'islamic religious studies' || l === 'irk') return 'irs';
      if (l === 'basic tech' || l === 'basic technology') return 'basic technology';
      if (l === 'bus studies' || l === 'business studies') return 'business studies';
      if (l === 'home ec' || l === 'home econ' || l === 'home economics') return 'home economics';
      return l;
    };
    const normSlot = (sl) => {
      const clean = String(sl || '').trim().toLowerCase();
      if (!clean) return 'midterm_ca';
      if (clean.includes('welcome') || clean.includes('mock') || clean === '1' || clean.startsWith('1.')) return 'welcome_test';
      if (clean.includes('mid-term') || clean.includes('midterm') || clean.includes('ca') || clean === '2' || clean.startsWith('2.')) return 'midterm_ca';
      if (clean.includes('custom') || clean === '4' || clean.startsWith('4.')) return 'custom_assessment';
      if (clean.includes('terminal') || clean.includes('examination') || clean.includes('exam') || clean === '3' || clean.startsWith('3.')) return 'examination';
      return clean;
    };
    const getClassMatches = (rawCls) => {
      const exact = String(rawCls || '').trim();
      if (!exact) return new Set(['all']);
      const stream = exact.replace(/\s+(Gold|Silver|Diamond|Green|Blue|Red|Yellow|Purple|Bronze|Ruby|Emerald|Pearl|[A-D])$/i, '').trim();
      const base = stream.replace(/\s+(Science|Art|Commercial)$/i, '').trim();
      return new Set([exact.toLowerCase(), stream.toLowerCase(), base.toLowerCase(), 'all'].filter(Boolean));
    };

    const currentSub = typeof subject === 'string' ? subject : (subject?.subject || subject?.name || '');
    const evtSub = normSub(policyEvent.subject);
    if (evtSub && normSub(currentSub) !== evtSub) return;

    const evtSlot = normSlot(policyEvent.assessmentSlot || policyEvent.assessmentType || policyEvent.slot);
    if (normSlot(assessmentSlot) !== evtSlot) return;

    const evtSession = String(policyEvent.session || '').trim().toLowerCase();
    if (evtSession && academicSession && evtSession !== String(academicSession).trim().toLowerCase()) return;

    const evtTerm = String(policyEvent.term || '').trim().toLowerCase();
    if (evtTerm && academicTerm && evtTerm !== String(academicTerm).trim().toLowerCase()) return;

    const evtClass = String(policyEvent.className || policyEvent.class || 'ALL').trim().toLowerCase();
    const studentClassSet = getClassMatches(student?.class);
    if (!studentClassSet.has(evtClass)) return;

    // Apply immediately for responsive UI, then confirm exact specificity hierarchy via heartbeat
    applyLiveCalculatorMode(policyEvent.calculatorMode || policyEvent.calculator_mode);
    heartbeatService.pingNow();
  }, [subject, assessmentSlot, academicSession, academicTerm, student?.class, applyLiveCalculatorMode]);

  // Ensure calculator stays closed when policy is 'none'
  useEffect(() => {
    if (activeCalculatorMode === 'none') {
      setIsCalculatorOpen(false);
    }
  }, [activeCalculatorMode]);

  // Block all keyboard shortcuts and context menu while exam screen is locked
  useEffect(() => {
    if (!isScreenLocked) return;
    const blockEvent = (e) => {
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', blockEvent, { capture: true });
    window.addEventListener('keypress', blockEvent, { capture: true });
    window.addEventListener('keyup', blockEvent, { capture: true });
    window.addEventListener('contextmenu', blockEvent, { capture: true });
    return () => {
      window.removeEventListener('keydown', blockEvent, { capture: true });
      window.removeEventListener('keypress', blockEvent, { capture: true });
      window.removeEventListener('keyup', blockEvent, { capture: true });
      window.removeEventListener('contextmenu', blockEvent, { capture: true });
    };
  }, [isScreenLocked]);

  // Initialize and subscribe to resilient autosave offline queue
  useEffect(() => {
    autosaveQueueService.initSession(sessionId, answers);
    const unsubscribe = autosaveQueueService.subscribe((status, pendingCount) => {
      setSyncState({ status, pendingCount });
    });
    return () => {
      unsubscribe();
    };
  }, [sessionId]);

  // 1. Dynamic Countdown Timer Effect (freezes immediately when locked by invigilator)
  useEffect(() => {
    if (isScreenLocked) {
      return;
    }

    if (timeRemaining <= 0) {
      if (!isAutoSubmitting.current) {
        handleAutoSubmit();
      }
      return;
    }

    const timer = setInterval(() => {
      if (isScreenLockedRef.current) {
        return;
      }
      setTimeRemaining((prev) => {
        if (isScreenLockedRef.current) return prev;
        if (prev <= 1) {
          clearInterval(timer);
          if (!isAutoSubmitting.current) {
            handleAutoSubmit();
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [timeRemaining, isScreenLocked]);

  // Live payload ref so 5s heartbeat interval isn't torn down every second
  const liveTelemetryRef = useRef({});
  liveTelemetryRef.current = {
    regNumber: regNo,
    studentId: student?.id,
    session_id: sessionId,
    subjectId: subject,
    subjectName: subject,
    classId: student?.class,
    session: academicSession,
    term: academicTerm,
    assessment_slot: assessmentSlot,
    assessmentSlot: assessmentSlot,
    slot: assessmentSlot,
    currentQuestionIndex: currentIndex,
    answeredCount: Object.keys(answers).length,
    totalQuestions: totalQuestions,
    remainingSeconds: timeRemaining,
    status: 'LIVE',
  };

  // 2. Dynamic 5-Second Workstation Heartbeat & Live Sync + Instant SSE Lock & Calculator Policy Subscription
  useEffect(() => {
    if (!student?.id) return;

    heartbeatService.startHeartbeat({
      getPayload: () => liveTelemetryRef.current,
      onLockStateChange: handleIncomingLockState,
      onCalculatorModeChange: applyLiveCalculatorMode,
      intervalMs: 5000,
    });

    const unsubscribeSse = heartbeatService.subscribeWorkstationEvents({
      regNumber: regNo,
      studentId: student?.id,
      sessionId,
      onLockStateChange: handleIncomingLockState,
      onCalculatorPolicyUpdate: handleCalculatorPolicySseUpdate,
    });

    return () => {
      heartbeatService.stopHeartbeat();
      unsubscribeSse();
    };
  }, [student?.id, regNo, subject, sessionId, handleIncomingLockState, applyLiveCalculatorMode, handleCalculatorPolicySseUpdate]);

  // Anti-Cheat Window Blur / Tab Switch Security Telemetry
  useEffect(() => {
    const handleBlurOrHide = () => {
      if (isScreenLockedRef.current) return;
      if (document.hidden || !document.hasFocus()) {
        heartbeatService.sendFlagEvent({
          regNumber: regNo,
          studentId: student?.id,
          session_id: sessionId,
          student_name: student?.first_name ? `${student.surname}, ${student.first_name}` : student?.surname,
          subject: subject,
          class_tier: student?.class,
          session: academicSession,
          term: academicTerm,
          assessment_slot: assessmentSlot,
          current_question: currentIndex,
          total_questions: totalQuestions,
          time_remaining: timeRemaining,
          is_blurred: true,
          status: 'FLAGGED',
        });
      }
    };

    window.addEventListener('blur', handleBlurOrHide);
    document.addEventListener('visibilitychange', handleBlurOrHide);

    return () => {
      window.removeEventListener('blur', handleBlurOrHide);
      document.removeEventListener('visibilitychange', handleBlurOrHide);
    };
  }, [regNo, student, sessionId, subject, assessmentSlot, currentIndex, totalQuestions, timeRemaining]);

  // 3. LocalStorage Real-Time Persistence for 100% Session & Crash Resilience
  useEffect(() => {
    try {
      storageService.saveAnswers(regNo, subject, answers);
      storageService.saveFlagged(regNo, subject, flagged);
      localStorage.setItem('cbt_current_index', JSON.stringify(currentIndex));
      localStorage.setItem('cbt_time_remaining', JSON.stringify(timeRemaining));
    } catch (e) {
      console.warn('LocalStorage save error:', e);
    }
  }, [currentIndex, answers, flagged, timeRemaining, regNo, subject]);

  const formatTime = (totalSecs) => {
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    const mStr = String(mins).padStart(2, '0');
    const sStr = String(secs).padStart(2, '0');
    return `${mStr}:${sStr}`;
  };

  const handleSelectOption = (optionKey) => {
    if (!activeQuestion || submitting || isScreenLockedRef.current) return;

    const qId = activeQuestion.id;
    const newAnswers = { ...answers, [qId]: optionKey };
    setAnswers(newAnswers);
    storageService.saveAnswers(regNo, subject, newAnswers);

    // 1. Immediately persist full state to browser storage
    // 2. Enqueue delta & full map into autosaveQueueService for background sync and silent retry
    if (student?.id || regNo) {
      autosaveQueueService.enqueue({
        studentId: student?.id,
        regNumber: regNo,
        subject: subjectName,
        assessmentSlot: assessmentSlot || 'welcome_test',
        session: academicSession || '2026/2027',
        term: academicTerm || '1st Term',
        questionId: qId,
        selectedOption: optionKey,
        answers: newAnswers,
        sessionId: sessionId,
        timestamp: Date.now(),
      });
    }
  };

  const handleClearSelection = (qId) => {
    if (!qId || submitting || isScreenLockedRef.current) return;
    const newAnswers = { ...answers };
    delete newAnswers[qId];
    setAnswers(newAnswers);
    storageService.saveAnswers(regNo, subject, newAnswers);

    if (student?.id || regNo) {
      autosaveQueueService.enqueue({
        studentId: student?.id,
        regNumber: regNo,
        subject: subjectName,
        assessmentSlot: assessmentSlot || 'welcome_test',
        session: academicSession || '2026/2027',
        term: academicTerm || '1st Term',
        questionId: qId,
        selectedOption: null,
        answers: newAnswers,
        sessionId: sessionId,
        timestamp: Date.now(),
      });
    }
  };

  const handleToggleFlag = () => {
    if (!activeQuestion || isScreenLockedRef.current) return;
    const qId = activeQuestion.id;
    const newFlagged = {
      ...flagged,
      [qId]: !flagged[qId],
    };
    setFlagged(newFlagged);
    storageService.saveFlagged(regNo, subject, newFlagged);
  };

  const subjectName = typeof subject === 'string' ? subject : (subject?.subject || subject?.name || '');

  const handleAutoSubmit = async () => {
    if (isAutoSubmitting.current || submitting || isScreenLockedRef.current) return;
    isAutoSubmitting.current = true;
    setSubmitting(true);
    heartbeatService.stopHeartbeat();

    try {
      await submitExam(student?.id, sessionId, answers, subjectName, {
        studentId: student?.id,
        student_id: student?.id,
        regNumber: regNo,
        reg_number: regNo,
        class: student?.class,
        subject: subjectName,
        assessment_slot: assessmentSlot || 'welcome_test',
        assessmentSlot: assessmentSlot || 'welcome_test',
        slot: assessmentSlot || 'welcome_test',
        session: academicSession || '2026/2027',
        term: academicTerm || '1st Term',
        config_id: configId || undefined,
        configId: configId || undefined
      });
    } catch (err) {
      console.warn('Auto-submit API warning:', err.message);
    } finally {
      try { localStorage.removeItem('cbt_lock_frozen_state'); } catch (_) {}
      autosaveQueueService.clearQueue(sessionId);
      storageService.clearAnswers(regNo, subjectName);
      storageService.clearFlagged(regNo, subjectName);
      onExamComplete({
        studentName: student?.first_name ? `${student.surname}, ${student.first_name}` : student?.surname,
        regNumber: regNo,
        studentClass: student?.class,
        subject: subjectName,
        totalQuestions: totalQuestions,
        answeredCount: Object.keys(answers).length,
        submitTime: new Date().toISOString(),
      });
    }
  };

  const handleConfirmManualSubmit = async () => {
    if (isScreenLockedRef.current || submitting) return;
    setSubmitting(true);
    heartbeatService.stopHeartbeat();
    try {
      await submitExam(student?.id, sessionId, answers, subjectName, {
        studentId: student?.id,
        student_id: student?.id,
        regNumber: regNo,
        reg_number: regNo,
        class: student?.class,
        subject: subjectName,
        assessment_slot: assessmentSlot || 'welcome_test',
        assessmentSlot: assessmentSlot || 'welcome_test',
        slot: assessmentSlot || 'welcome_test',
        session: academicSession || '2026/2027',
        term: academicTerm || '1st Term',
        config_id: configId || undefined,
        configId: configId || undefined
      });
    } catch (err) {
      console.warn('Submit API warning:', err.message);
    } finally {
      try { localStorage.removeItem('cbt_lock_frozen_state'); } catch (_) {}
      autosaveQueueService.clearQueue(sessionId);
      storageService.clearAnswers(regNo, subjectName);
      storageService.clearFlagged(regNo, subjectName);
      setIsSubmitModalOpen(false);
      onExamComplete({
        studentName: student?.first_name ? `${student.surname}, ${student.first_name}` : student?.surname,
        regNumber: regNo,
        studentClass: student?.class,
        subject: subjectName,
        totalQuestions,
        answeredCount: Object.keys(answers).length,
        submitTime: new Date().toISOString(),
      });
    }
  };

  const isTimerLow = timeRemaining < 300; // Under 5 minutes remaining
  const activeQuestionId = activeQuestion?.id;
  const selectedOption = activeQuestionId ? answers[activeQuestionId] : null;
  const isQuestionFlagged = activeQuestionId ? Boolean(flagged[activeQuestionId]) : false;

  const getDiagramUrl = (question) => {
    if (!question) return null;
    const rawUrl = question.diagram_image_url || question.diagram_filename || question.diagram_url || question.diagram;
    if (!rawUrl || String(rawUrl).trim() === '') return null;
    const pathStr = String(rawUrl).trim();
    if (pathStr.startsWith('http://') || pathStr.startsWith('https://')) return pathStr;
    const cleanPath = pathStr.startsWith('/') ? pathStr : `/${pathStr}`;
    return `${window.location.origin}${cleanPath}`;
  };

  const diagramUrl = getDiagramUrl(activeQuestion);

  // Dynamic Comprehension Passage & Instruction Extraction
  const rawQuestionText = activeQuestion?.question_text || '';
  const passageMatch = rawQuestionText.match(/\[PASSAGE:\s*([\s\S]*?)\]/);
  const hasPassage = Boolean(passageMatch);
  const passageText = passageMatch ? passageMatch[1].trim() : null;

  const instructionMatch = rawQuestionText.match(/\[INSTRUCTION:\s*([\s\S]*?)\]/);
  const hasInstruction = Boolean(instructionMatch);
  const instructionText = instructionMatch ? instructionMatch[1].trim() : null;

  const cleanStem = rawQuestionText
    .replace(/\[PASSAGE:\s*([\s\S]*?)\]/g, '')
    .replace(/\[INSTRUCTION:\s*([\s\S]*?)\]/g, '')
    .trim();

  return (
    <div className="min-h-screen bg-[#F4F6F9] dark:bg-slate-950 text-[#1E242B] dark:text-slate-100 flex flex-col font-sans select-none transition-colors">
      {/* 1. TOP APP BAR WITH FLUTTER BRANDING (#F96302) */}
      <header className="bg-[#F96302] text-white px-4 sm:px-6 py-3 sticky top-0 z-30 flex items-center justify-between shadow-md">
        {/* Left: School Crest Logo Badge & Branding */}
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-white rounded-full p-1 shadow-md flex items-center justify-center shrink-0 border border-white">
            <img
              src="./school_logo.jpg"
              alt="School Logo"
              className="w-full h-full object-contain rounded-full"
              onError={(e) => { e.target.style.display = 'none'; }}
            />
          </div>
          <div className="hidden sm:block">
            <h1 className="text-base font-bold leading-tight text-white tracking-tight">Anthony Whitebridge Academy</h1>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-extrabold text-white/90 tracking-wider">OFFLINE CBT EXAM PORTAL</span>
              <span className="px-1.5 py-0.5 bg-white/25 rounded text-[10px] font-bold text-white uppercase">{subject}</span>
              {isRetake && (
                <span className="px-1.5 py-0.5 bg-amber-300 text-amber-950 rounded text-[10px] font-extrabold uppercase">
                  Sitting #{sittingNumber || 2}
                </span>
              )}
            </div>
          </div>
          <div className="sm:hidden">
            <h1 className="text-xs font-bold uppercase text-white">{subject}</h1>
            <p className="text-[10px] text-white/80 font-bold">OFFLINE CBT PORTAL</p>
          </div>
        </div>

        {/* Right Controls: Sync Badge, Timer Pill & Submit Button */}
        <div className="flex items-center gap-2 sm:gap-3">
          {/* Real-time Autosave Sync Status Indicator Badge */}
          {syncState.status === 'RECONNECTING' ? (
            <div className="flex items-center gap-1.5 px-3 py-1.5 bg-amber-400 text-amber-950 rounded-xl text-xs font-bold shadow-sm animate-pulse border border-amber-300">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-950 shrink-0" />
              <span className="truncate max-w-[120px] sm:max-w-none">
                Reconnecting to server...
              </span>
            </div>
          ) : syncState.status === 'SYNCING' ? (
            <div className="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 bg-white/20 text-white rounded-xl text-xs font-semibold">
              <RefreshCw className="w-3.5 h-3.5 text-white animate-spin shrink-0" />
              <span>Saving...</span>
            </div>
          ) : (
            <div className="hidden md:flex items-center gap-1.5 px-2.5 py-1.5 bg-white/15 text-white rounded-xl text-xs font-medium">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
              <span>Saved</span>
            </div>
          )}

          {/* 60-Minute Countdown Timer Display */}
          <div
            className={`px-3.5 py-1.5 rounded-full flex items-center gap-2 transition-all shadow-sm ${
              isTimerLow
                ? 'bg-[#DC2626] text-white animate-urgent-pulse shadow-red-600/50'
                : 'bg-white dark:bg-slate-900 text-[#1E242B] dark:text-slate-100 border border-transparent dark:border-slate-800'
            }`}
          >
            <Clock className={`w-4 h-4 ${isTimerLow ? 'text-white' : 'text-[#F96302]'}`} />
            <div className="flex flex-col text-left">
              <span className={`text-[9px] font-extrabold leading-none tracking-wider uppercase ${isTimerLow ? 'text-white/90' : 'text-[#64748B] dark:text-slate-400'}`}>
                TIME REMAINING
              </span>
              <span className={`text-base font-bold font-mono leading-tight ${isTimerLow ? 'text-white' : 'text-[#1E242B] dark:text-slate-100'}`}>
                {formatTime(timeRemaining)}
              </span>
            </div>
          </div>

          {/* Header Calculator Trigger (Hidden/Disabled when calculatorMode === 'none') */}
          {activeCalculatorMode !== 'none' && (
            <button
              onClick={() => {
                if (!isScreenLocked) setIsCalculatorOpen(!isCalculatorOpen);
              }}
              disabled={isScreenLocked}
              className="p-2.5 bg-white/20 hover:bg-white/30 disabled:opacity-50 text-white rounded-xl transition-colors flex items-center gap-1.5 text-xs font-bold cursor-pointer"
              title={activeCalculatorMode === 'scientific' ? 'Open Scientific Calculator' : 'Open Basic Calculator'}
            >
              <Calculator className="w-4 h-4 text-white" />
              <span className="hidden sm:inline">{activeCalculatorMode === 'scientific' ? 'Sci Calc' : 'Calc'}</span>
            </button>
          )}

          {/* Header Submit Button */}
          <button
            onClick={() => {
              if (!isScreenLocked) setIsSubmitModalOpen(true);
            }}
            disabled={isScreenLocked}
            className="px-4 py-2.5 bg-[#1E242B] dark:bg-slate-900 hover:bg-slate-800 dark:hover:bg-slate-800 disabled:opacity-50 text-white font-bold text-xs sm:text-sm rounded-xl shadow-md transition-all flex items-center gap-1.5 uppercase tracking-wider cursor-pointer border border-transparent dark:border-slate-700"
          >
            <Send className="w-4 h-4" />
            <span>SUBMIT EXAM</span>
          </button>
        </div>
      </header>

      {/* 2. MAIN SPLIT LAYOUT (MAIN AREA + SIDEBAR) */}
      <div className="flex-1 max-w-[1280px] w-full mx-auto p-4 sm:p-6 grid grid-cols-1 lg:grid-cols-12 gap-6">

        {/* LEFT COLUMN: QUESTION CONTENT & OPTIONS (8 COLS) */}
        <div className="lg:col-span-8 flex flex-col gap-4">

          {/* Question Index Indicator Card */}
          <div className="bg-white dark:bg-slate-900 border border-[#E2E8F0] dark:border-slate-800 rounded-xl p-4 flex items-center justify-between shadow-sm transition-colors">
            <div className="flex items-center gap-3">
              <span className="px-3 py-1.5 bg-[#F96302] text-white font-bold text-xs rounded-lg uppercase tracking-wider shadow-sm">
                Question {currentIndex + 1} of {totalQuestions}
              </span>
              <span className={`px-2.5 py-1 rounded-md text-xs font-bold flex items-center gap-1.5 ${
                selectedOption
                  ? 'bg-emerald-100/80 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800'
                  : 'bg-slate-100 dark:bg-slate-800 text-[#64748B] dark:text-slate-400'
              }`}>
                <CheckCircle2 className={`w-3.5 h-3.5 ${selectedOption ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400'}`} />
                <span>{selectedOption ? `ANSWERED (${selectedOption})` : 'UNANSWERED'}</span>
              </span>
              {syncState.status === 'RECONNECTING' && (
                <span className="px-2 py-0.5 rounded text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-300 animate-pulse flex items-center gap-1">
                  <AlertTriangle className="w-3 h-3 text-amber-700" />
                  <span>Syncing offline...</span>
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                onClick={handleToggleFlag}
                className={`px-3 py-1 rounded-lg border text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                  isQuestionFlagged
                    ? 'bg-amber-100 dark:bg-amber-950/50 border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-300 shadow-sm'
                    : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'
                }`}
              >
                <Bookmark className={`w-3.5 h-3.5 ${isQuestionFlagged ? 'fill-current text-amber-600 dark:text-amber-400' : ''}`} />
                <span>{isQuestionFlagged ? 'Flagged' : 'Flag'}</span>
              </button>
              <span className="text-xs text-[#64748B] dark:text-slate-400 font-semibold font-mono hidden sm:inline">
                SESSION #{sessionId}
              </span>
            </div>
          </div>

          {/* Question Body Card */}
          <div className="bg-white dark:bg-slate-900 border border-[#E2E8F0] dark:border-slate-800 rounded-2xl p-6 sm:p-8 flex-1 flex flex-col justify-between shadow-md transition-colors">
            <div>
              {/* Question Text & Options */}
              {activeQuestion ? (
                <div className="space-y-4">
                  {/* Conditional Read Comprehension Passage Action Button */}
                  {hasPassage && (
                    <div>
                      <button
                        type="button"
                        onClick={() => setIsPassageOpen(true)}
                        className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-orange-50 dark:bg-orange-950/40 text-[#F96302] dark:text-orange-400 border border-[#F96302]/30 hover:bg-[#F96302] hover:text-white font-bold text-xs sm:text-sm shadow-sm transition-all cursor-pointer group"
                      >
                        <BookOpen className="w-4 h-4 transition-transform group-hover:scale-110" />
                        <span>Read Comprehension Passage</span>
                      </button>
                    </div>
                  )}

                  {/* Conditional Dynamic Instruction Banner */}
                  {hasInstruction && (
                    <div className="mb-3 p-3 bg-blue-500/10 border-l-4 border-blue-500 rounded-r text-blue-900 dark:text-blue-200 text-sm font-medium">
                      <span className="font-bold mr-1">📌 INSTRUCTION:</span> <MathRenderer content={instructionText} />
                    </div>
                  )}

                  <h2 className="text-lg sm:text-xl font-bold text-[#1E242B] dark:text-slate-100 leading-relaxed tracking-tight">
                    <MathRenderer content={cleanStem} />
                  </h2>

                  {/* Question Diagram Asset */}
                  {diagramUrl && (
                    <div
                      onClick={() => setLightboxImage(diagramUrl)}
                      className="my-3 p-3 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden cursor-pointer hover:border-[#F96302] transition-colors relative group max-w-full inline-block"
                    >
                      <img
                        src={diagramUrl}
                        alt="Question Diagram"
                        className="max-h-56 rounded-lg object-contain"
                      />
                      <div className="absolute top-2 right-2 px-2 py-1 bg-slate-900/80 text-white rounded text-[10px] font-bold flex items-center gap-1 opacity-90 group-hover:opacity-100">
                        <ZoomIn className="w-3 h-3 text-[#F96302]" />
                        <span>Click to Expand</span>
                      </div>
                    </div>
                  )}

                  <hr className="border-slate-200 dark:border-slate-800 my-4" />

                  {/* Options A, B, C, D */}
                  <div className="space-y-3.5 pt-2">
                    {[
                      { key: 'A', text: activeQuestion.option_a },
                      { key: 'B', text: activeQuestion.option_b },
                      { key: 'C', text: activeQuestion.option_c },
                      { key: 'D', text: activeQuestion.option_d },
                    ].map((opt) => {
                      if (!opt.text) return null;
                      const selected = selectedOption === opt.key;

                      return (
                        <button
                          key={opt.key}
                          onClick={() => handleSelectOption(opt.key)}
                          className={`w-full text-left p-4 rounded-xl border transition-all flex items-center gap-4 group cursor-pointer ${
                            selected
                              ? 'bg-orange-50/95 dark:bg-orange-950/50 border-[#F96302] text-[#1E242B] dark:text-orange-100 shadow-md ring-2 ring-[#F96302]'
                              : 'bg-white dark:bg-slate-800/80 border-[#E2E8F0] dark:border-slate-700 text-[#334155] dark:text-slate-200 hover:border-slate-300 dark:hover:border-slate-600 hover:bg-slate-50 dark:hover:bg-slate-800 shadow-sm'
                          }`}
                        >
                          {/* Circle Option Indicator */}
                          <div
                            className={`w-9 h-9 rounded-full flex items-center justify-center font-bold text-sm shrink-0 border transition-colors ${
                              selected
                                ? 'bg-[#F96302] border-[#F96302] text-white shadow-sm'
                                : 'bg-[#F1F5F9] dark:bg-slate-700 border-[#CBD5E1] dark:border-slate-600 text-[#1E242B] dark:text-slate-200 group-hover:bg-slate-200 dark:group-hover:bg-slate-600'
                            }`}
                          >
                            {opt.key}
                          </div>

                          {/* Option Content Text */}
                          <div className="flex-1 font-semibold text-sm sm:text-base leading-relaxed">
                            <MathRenderer content={opt.text} />
                          </div>

                          {selected && (
                            <CheckCircle2 className="w-5 h-5 text-[#F96302] shrink-0" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="text-slate-500 dark:text-slate-400 py-10 text-center font-bold">No question data available.</div>
              )}
            </div>

            {/* ACTION TOOLBAR: Previous / Clear / Next */}
            <div className="flex items-center justify-between pt-6 border-t border-slate-200 dark:border-slate-800 mt-6">
              <button
                onClick={() => {
                  if (!isScreenLocked) setCurrentIndex((prev) => Math.max(0, prev - 1));
                }}
                disabled={isScreenLocked || currentIndex === 0}
                className="px-5 py-3.5 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed border border-[#E2E8F0] dark:border-slate-700 text-[#1E242B] dark:text-slate-200 font-bold text-xs sm:text-sm rounded-xl transition-all flex items-center gap-2 cursor-pointer"
              >
                <ChevronLeft className="w-4 h-4" />
                <span>PREVIOUS QUESTION</span>
              </button>

              {selectedOption && (
                <button
                  onClick={() => handleClearSelection(activeQuestionId)}
                  disabled={isScreenLocked}
                  className="text-xs font-semibold text-[#64748B] dark:text-slate-400 hover:text-[#1E242B] dark:hover:text-slate-200 transition-colors underline cursor-pointer disabled:opacity-40"
                >
                  Clear Selection
                </button>
              )}

              <button
                onClick={() => {
                  if (isScreenLocked) return;
                  if (currentIndex < totalQuestions - 1) {
                    setCurrentIndex((prev) => prev + 1);
                  } else {
                    setIsSubmitModalOpen(true);
                  }
                }}
                disabled={isScreenLocked}
                className="px-6 py-3.5 bg-[#F96302] hover:bg-[#E05500] disabled:opacity-40 text-white font-extrabold text-xs sm:text-sm rounded-xl shadow-md shadow-[#F96302]/30 transition-all flex items-center gap-2 uppercase tracking-wider cursor-pointer"
              >
                <span>{currentIndex < totalQuestions - 1 ? 'NEXT QUESTION' : 'FINISH & SUBMIT'}</span>
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>

        {/* RIGHT COLUMN: QUESTION PALETTE SIDEBAR GRID (4 COLS) */}
        <div className="lg:col-span-4">
          <QuestionPalette
            totalQuestions={totalQuestions}
            currentIndex={currentIndex}
            answers={answers}
            flagged={flagged}
            questions={questions}
            student={student}
            onSelectQuestion={(idx) => {
              if (!isScreenLocked) setCurrentIndex(idx);
            }}
            onSubmitTrigger={() => {
              if (!isScreenLocked) setIsSubmitModalOpen(true);
            }}
          />
        </div>

      </div>

      {/* Lightbox Modal for Diagram Expansion */}
      {lightboxImage && (
        <div className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-4">
          <div className="max-w-4xl w-full bg-[#1E242B] border-2 border-[#F96302] rounded-2xl overflow-hidden shadow-2xl p-4 flex flex-col max-h-[85vh]">
            <div className="flex items-center justify-between pb-3 border-b border-slate-700">
              <span className="text-white font-bold text-sm flex items-center gap-2">
                <ImageIcon className="w-4 h-4 text-[#F96302]" />
                Diagram Inspection Lightbox
              </span>
              <button onClick={() => setLightboxImage(null)} className="text-white hover:text-orange-400 p-1">
                <X className="w-6 h-6" />
              </button>
            </div>
            <div className="flex-1 p-4 flex items-center justify-center overflow-auto">
              <img src={lightboxImage} alt="Expanded Diagram" className="max-h-[70vh] object-contain rounded-lg" />
            </div>
          </div>
        </div>
      )}

      {/* Slide-Over Comprehension Passage Drawer */}
      <PassageDrawer
        isOpen={isPassageOpen}
        onClose={() => setIsPassageOpen(false)}
        passage={passageText}
      />

      {/* Popover Calculator Modal (3-mode policy gated) */}
      <CalculatorModal
        isOpen={isCalculatorOpen && !isScreenLocked && activeCalculatorMode !== 'none'}
        mode={activeCalculatorMode}
        onClose={() => setIsCalculatorOpen(false)}
      />

      {/* Manual Submit Confirmation Modal */}
      <SubmitModal
        isOpen={isSubmitModalOpen && !isScreenLocked}
        totalQuestions={totalQuestions}
        answeredCount={Object.keys(answers).length}
        submitting={submitting}
        onConfirm={handleConfirmManualSubmit}
        onCancel={() => setIsSubmitModalOpen(false)}
      />

      {/* Full-Screen Non-Dismissible Invigilator Screen Lock Overlay */}
      {isScreenLocked && (
        <div
          className="fixed inset-0 z-[100] bg-slate-950/95 backdrop-blur-md flex items-center justify-center p-6 select-none"
          role="dialog"
          aria-modal="true"
          aria-labelledby="exam-lock-title"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="max-w-lg w-full bg-slate-900 border-2 border-amber-500/60 rounded-3xl p-8 shadow-2xl shadow-amber-500/10 text-center space-y-6">
            <div className="w-20 h-20 rounded-2xl bg-amber-500/15 border-2 border-amber-500/40 flex items-center justify-center mx-auto text-amber-400">
              <Lock className="w-10 h-10" />
            </div>

            <div className="space-y-2">
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-500/20 border border-amber-500/30 text-amber-300 text-[11px] font-extrabold uppercase tracking-widest">
                <ShieldAlert className="w-3.5 h-3.5" />
                <span>Invigilator Control Active</span>
              </span>
              <h2 id="exam-lock-title" className="text-2xl sm:text-3xl font-black text-white tracking-tight">
                Exam Locked by Invigilator
              </h2>
              <p className="text-sm text-slate-300 leading-relaxed">
                Your exam screen has been temporarily paused by an invigilator. All answer selections, navigation, and keyboard controls are locked until cleared.
              </p>
            </div>

            <div className="bg-slate-950/90 border border-slate-800 rounded-2xl p-4 grid grid-cols-2 gap-3 text-left text-xs">
              <div>
                <p className="text-slate-500 font-bold uppercase text-[10px]">Candidate</p>
                <p className="text-white font-bold truncate mt-0.5">
                  {student?.first_name ? `${student.surname}, ${student.first_name}` : (student?.surname || regNo)}
                </p>
                <p className="text-slate-400 font-mono text-[11px]">{regNo}</p>
              </div>
              <div className="text-right">
                <p className="text-slate-500 font-bold uppercase text-[10px]">Timer Frozen At</p>
                <p className="text-amber-400 font-mono font-black text-lg mt-0.5">{formatTime(timeRemaining)}</p>
                <p className="text-[10px] font-bold uppercase tracking-wider text-emerald-400">Zero Time Lost</p>
              </div>
            </div>

            <p className="text-xs text-slate-400">
              Please remain seated and wait for the invigilator to unlock your workstation. Your exam will resume automatically on the exact question and remaining time.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
