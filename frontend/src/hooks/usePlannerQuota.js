import { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { API_URL } from '../config/mapConfig';

export function usePlannerQuota() {
  const [quota, setQuota] = useState(null);
  const [error, setError] = useState('');
  const sequence = useRef({ request: 0, pending: false });
  const refresh = useCallback(() => {
    const request = ++sequence.current.request;
    sequence.current.pending = true;
    return axios.get(`${API_URL}/missions/planner-quota`, { timeout: 10000 }).then(response => {
      if (request !== sequence.current.request) return;
      setQuota(response.data.data);
      setError('');
    }).catch(() => {
      if (request !== sequence.current.request) return;
      setError('Unable to check your active drones. Retrying…');
    }).finally(() => {
      if (request === sequence.current.request) sequence.current.pending = false;
    });
  }, []);

  useEffect(() => {
    const requests = sequence.current;
    refresh();
    const timer = setInterval(() => {
      if (!requests.pending) refresh();
    }, 5000);
    window.addEventListener('planner-quota-changed', refresh);
    return () => {
      ++requests.request;
      clearInterval(timer);
      window.removeEventListener('planner-quota-changed', refresh);
    };
  }, [refresh]);

  return { quota, quotaError: error, refreshQuota: refresh };
}
