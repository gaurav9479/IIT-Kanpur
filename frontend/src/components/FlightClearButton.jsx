import { useRef, useState } from 'react';
import { LogOut, Trash2 } from 'lucide-react';
import axios from 'axios';
import { API_URL } from '../config/mapConfig';

async function activeFlights() {
  const response = await axios.get(`${API_URL}/missions/planner-quota`, { timeout: 10000 });
  return response.data.data.drones;
}

export default function FlightClearButton({ terminate = false, collapsed, disabled, className, onCleared }) {
  const dialog = useRef(null);
  const [flights, setFlights] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const label = terminate ? 'Terminate Session' : 'Clear my flights';
  const Icon = terminate ? LogOut : Trash2;

  const open = async () => {
    setBusy(true);
    setError('');
    try {
      setFlights(await activeFlights());
    } catch {
      setError('Could not check flights. Check your connection and try again.');
    } finally {
      setBusy(false);
      dialog.current?.showModal();
    }
  };

  const confirm = async () => {
    setBusy(true);
    try {
      // Cancel only the IDs shown at confirmation, even if another tab launches a new flight.
      await Promise.allSettled(flights.map(({ droneId }) =>
        axios.post(`${API_URL}/missions/planner-drones/${droneId}/cancel`, {}, { timeout: 15000 })
      ));
      window.dispatchEvent(new Event('planner-quota-changed'));
      const remaining = await activeFlights();
      if (remaining.length) {
        setError(`${remaining.length} ${remaining.length === 1 ? 'flight is' : 'flights are'} still active. Review the list and try again.`);
        return;
      }
      if (terminate) {
        try { localStorage.removeItem('skytrace-planner-name'); } catch { /* Storage may be disabled. */ }
        window.location.replace('/');
      } else {
        dialog.current.close();
        onCleared();
      }
    } catch {
      setError('Could not verify the remaining flights. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button type="button" onClick={open} disabled={disabled || busy} aria-haspopup="dialog"
        aria-label={label} title={collapsed ? label : undefined} className={className}>
        <Icon size={terminate ? 16 : 14} />
        {!collapsed && <span>{busy ? 'Please wait…' : label}</span>}
      </button>
      <dialog ref={dialog} aria-label={label} onCancel={event => { if (busy) event.preventDefault(); }}
        className="fixed inset-0 m-auto w-[min(25rem,90vw)] rounded-2xl bg-white p-6 text-navy-900 shadow-2xl backdrop:bg-slate-950/40">
        <h2 className="text-lg font-bold">{label}?</h2>
        {error ? <p role="alert" className="mt-3 text-sm text-red-700">{error}</p> : (
          <div className="mt-3 space-y-2 text-sm">
            <p>{flights.length
              ? `This will cancel ${flights.length} active ${flights.length === 1 ? 'flight' : 'flights'} for your IP and free the slots.`
              : 'There are no active flights for your IP.'}</p>
            {flights.length > 0 && (
              <ul className="max-h-[40vh] overflow-y-auto divide-y divide-slate-200 rounded-xl bg-slate-50 px-3">
                {flights.map(flight => (
                  <li key={flight.droneId} className="flex justify-between gap-2 py-2">
                    <span className="truncate">{flight.displayName}</span>
                    <span className="font-mono text-xs text-slate-500">{flight.droneId.slice(-8)}</span>
                  </li>
                ))}
              </ul>
            )}
            {terminate && <p>Your saved planner name and draft will be cleared. You’ll return to Overview.</p>}
          </div>
        )}
        <div className="mt-5 flex justify-end gap-2 text-sm font-bold">
          <button type="button" disabled={busy} onClick={() => dialog.current.close()}
            className="rounded-lg border border-slate-200 px-4 py-2 hover:bg-slate-50">
            {error || (!terminate && !flights.length) ? 'Close' : 'Go back'}
          </button>
          {!error && (terminate || flights.length > 0) && (
            <button type="button" disabled={busy} onClick={confirm}
              className="rounded-lg bg-red-600 px-4 py-2 text-white hover:bg-red-700 disabled:opacity-60">
              {busy ? 'Please wait…' : label}
            </button>
          )}
        </div>
      </dialog>
    </>
  );
}
