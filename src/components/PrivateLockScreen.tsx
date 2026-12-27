import React, { useState } from 'react';
import { Eye, EyeOff, Loader2, Lock, ShieldCheck } from 'lucide-react';
import {
  unlockWithPasscode,
  type AuthRole,
  type LockMode,
} from '../services/privateAuth';

interface PrivateLockScreenProps {
  mode: LockMode;
  onUnlocked: (mode: LockMode, role?: AuthRole) => void;
}

export function PrivateLockScreen({ mode, onUnlocked }: PrivateLockScreenProps) {
  const [passcode, setPasscode] = useState('');
  const [showPasscode, setShowPasscode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmed = passcode.trim();
    if (!trimmed) {
      setError('প্রবেশ করতে আপনার পাসওয়ার্ড লিখুন।');
      return;
    }

    setSubmitting(true);
    const res = await unlockWithPasscode(trimmed);
    setSubmitting(false);
    if (!res.ok) {
      setError('ভুল পাসওয়ার্ড। আবার চেষ্টা করুন।');
      return;
    }
    setPasscode('');
    onUnlocked(res.mode || mode, res.role || 'admin');
  };

  return (
    <div className="min-h-dvh w-full bg-slate-950 text-slate-100 flex items-center justify-center p-4">
      <div className="w-full max-w-sm rounded-3xl bg-slate-900 border border-slate-800 shadow-2xl overflow-hidden">
        <div className="px-6 pt-8 pb-5 text-center space-y-3 border-b border-slate-800/80">
          <div className="mx-auto w-14 h-14 rounded-2xl bg-slate-950 border border-slate-700 flex items-center justify-center shadow-inner">
            <img
              src="/assets/aistudio/file_0000000034fc8208ae44a8d8764b1d87_2e94becc.png"
              alt="Live Digital BD"
              className="w-10 h-10 rounded-xl object-contain"
            />
          </div>
          <div className="space-y-1">
            <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-blue-400">
              <Lock className="w-3.5 h-3.5" />
              <span>Private Access</span>
            </div>
            <h1 className="text-xl font-bold tracking-tight text-white">Live Digital BD</h1>
            <p className="text-xs text-slate-400 leading-relaxed">
              প্রবেশ করতে প্রতিবার পাসওয়ার্ড দিন।
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="lock-passcode-input" className="block text-xs font-medium text-slate-300">
              Password
            </label>
            <div className="relative">
              <input
                id="lock-passcode-input"
                type={showPasscode ? 'text' : 'password'}
                value={passcode}
                onChange={(e) => setPasscode(e.target.value)}
                autoComplete="off"
                autoFocus
                placeholder="Enter password"
                className="w-full min-h-[46px] pl-3.5 pr-11 rounded-xl bg-slate-950 border border-slate-700 focus:border-blue-500 focus:outline-none text-sm text-white placeholder:text-slate-500"
              />
              <button
                type="button"
                onClick={() => setShowPasscode((v) => !v)}
                aria-label={showPasscode ? 'Hide password' : 'Show password'}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-2 text-slate-400 hover:text-white transition-colors"
              >
                {showPasscode ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl bg-rose-950/60 border border-rose-800/70 px-3.5 py-2.5 text-xs text-rose-200 leading-relaxed"
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full min-h-[46px] rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
          >
            {submitting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Unlocking...</span>
              </>
            ) : (
              <>
                <Lock className="w-4 h-4" />
                <span>Unlock</span>
              </>
            )}
          </button>

          <div className="pt-2 flex items-start gap-2 text-[11px] text-slate-500 leading-relaxed">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0 mt-0.5" />
            <span>Protected session — password is required every time you open the app.</span>
          </div>
        </form>
      </div>
    </div>
  );
}
