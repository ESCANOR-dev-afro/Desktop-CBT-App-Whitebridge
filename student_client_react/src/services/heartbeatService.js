/**
 * heartbeatService.js
 * Dynamic Workstation Heartbeat & Live Sync Service.
 * Transmits 5-second background telemetry to server to track live candidate exam progress.
 */

import { getApiBaseUrl } from '../api';

let heartbeatTimer = null;
let isTransmitting = false;

export const heartbeatService = {
  /**
   * Start 5-second background heartbeat interval
   * @param {Object} config Configuration object
   * @param {Function} config.getPayload Callback function returning current live metrics
   * @param {Function} [config.onLockStateChange] Optional callback receiving authoritative lockState
   * @param {number} [config.intervalMs=5000] Ping frequency in milliseconds (default: 5000ms)
   */
  startHeartbeat: ({ getPayload, onLockStateChange, intervalMs = 5000 }) => {
    heartbeatService.stopHeartbeat();

    const sendPing = async () => {
      if (isTransmitting) return;
      isTransmitting = true;
      try {
        const payload = typeof getPayload === 'function' ? getPayload() : null;
        if (!payload || !payload.regNumber) {
          isTransmitting = false;
          return;
        }

        const baseUrl = getApiBaseUrl();
        const endpoint = `${baseUrl}/student/session-heartbeat`;

        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });

        if (!response.ok) {
          console.warn(`⚠️ heartbeatService: Server returned HTTP ${response.status}`);
        } else {
          const data = await response.json().catch(() => null);
          if (data && data.lockState && typeof onLockStateChange === 'function') {
            onLockStateChange(data.lockState);
          }
        }
      } catch (err) {
        console.warn('⚠️ heartbeatService: Background ping error (retrying next interval):', err.message);
      } finally {
        isTransmitting = false;
      }
    };

    // Immediate initial ping
    sendPing();

    // Start 5-second interval timer
    heartbeatTimer = setInterval(sendPing, intervalMs);
  },

  /**
   * Subscribes to immediate Server-Sent Events (SSE) lock/unlock pushes on port 3000.
   */
  subscribeWorkstationEvents: ({ regNumber, studentId, sessionId, onLockStateChange }) => {
    if (typeof EventSource === 'undefined') {
      return () => {};
    }
    try {
      const baseUrl = getApiBaseUrl();
      const params = new URLSearchParams();
      if (regNumber) params.append('reg_number', regNumber);
      if (studentId) params.append('student_id', String(studentId));
      if (sessionId) params.append('session_id', String(sessionId));

      const es = new EventSource(`${baseUrl}/exam/workstation-events?${params.toString()}`);
      const handleLockEvent = (evt) => {
        try {
          const parsed = JSON.parse(evt.data);
          if (parsed && typeof onLockStateChange === 'function') {
            onLockStateChange(parsed);
          }
        } catch (_) {}
      };
      es.addEventListener('lock_state', handleLockEvent);
      return () => {
        es.removeEventListener('lock_state', handleLockEvent);
        es.close();
      };
    } catch (_) {
      return () => {};
    }
  },

  /**
   * Stop running heartbeat interval safely
   */
  stopHeartbeat: () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    isTransmitting = false;
  },

  /**
   * Immediately transmits a security alert/flag event to server
   */
  sendFlagEvent: async (payload = {}) => {
    try {
      const baseUrl = getApiBaseUrl();
      const endpoint = `${baseUrl}/exam/node-heartbeat`;
      await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...payload,
          is_blurred: true,
          status: 'FLAGGED',
          event: 'WINDOW_BLUR_TAB_SWITCH',
        }),
      });
    } catch (_) {}
  },
};

export default heartbeatService;
