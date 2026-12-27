import React, { useState } from 'react';
import { Check, Copy, KeyRound, Lock, Monitor, Moon, ShieldCheck, Smartphone, Sun } from 'lucide-react';
import type { AppSettings } from '../types/browser';
import {
  ANDROID_KOTLIN_BRIDGE_SNIPPET,
  getAndroidEnvironmentSummary,
} from '../services/androidBridge';
import {
  changeCreatorPasscode,
  changeLockPasscode,
  isAppLockDisabled,
  type LockMode,
} from '../services/privateAuth';

interface SettingsViewProps {
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  lockMode?: LockMode;
  onLockNow?: () => void | Promise<void>;
  onNotify?: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export function SettingsView({
  settings,
  onUpdateSettings,
  lockMode = 'claimed',
  onLockNow,
  onNotify,
}: SettingsViewProps) {
  const [copiedCode, setCopiedCode] = useState(false);
  const [currentPasscode, setCurrentPasscode] = useState('');
  const [newPasscode, setNewPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [passcodeSaving, setPasscodeSaving] = useState(false);
  const [passcodeMsg, setPasscodeMsg] = useState<{ text: string; tone: 'error' | 'success' } | null>(null);
  const [newCreatorPasscode, setNewCreatorPasscode] = useState('');
  const [confirmCreatorPasscode, setConfirmCreatorPasscode] = useState('');
  const [creatorSaving, setCreatorSaving] = useState(false);
  const [creatorMsg, setCreatorMsg] = useState<{ text: string; tone: 'error' | 'success' } | null>(null);
  const androidEnv = getAndroidEnvironmentSummary();

  const handleChangePasscode = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasscodeMsg(null);
    if (!currentPasscode.trim() || newPasscode.trim().length < 4) {
      setPasscodeMsg({ text: 'Current passcode and a new passcode (min 4 chars) are required.', tone: 'error' });
      return;
    }
    if (newPasscode.trim() !== confirmPasscode.trim()) {
      setPasscodeMsg({ text: 'New passcodes do not match.', tone: 'error' });
      return;
    }
    setPasscodeSaving(true);
    const res = await changeLockPasscode(currentPasscode.trim(), newPasscode.trim());
    setPasscodeSaving(false);
    if (!res.ok) {
      setPasscodeMsg({ text: res.error || 'Could not update passcode.', tone: 'error' });
      return;
    }
    setCurrentPasscode('');
    setNewPasscode('');
    setConfirmPasscode('');
    setPasscodeMsg({ text: 'Passcode updated successfully.', tone: 'success' });
    onNotify?.('Lock passcode updated', 'success');
  };

  const handleChangeCreatorPasscode = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatorMsg(null);
    if (newCreatorPasscode.trim().length < 4) {
      setCreatorMsg({ text: 'New creator passcode must be at least 4 characters.', tone: 'error' });
      return;
    }
    if (newCreatorPasscode.trim() !== confirmCreatorPasscode.trim()) {
      setCreatorMsg({ text: 'Creator passcodes do not match.', tone: 'error' });
      return;
    }
    setCreatorSaving(true);
    const res = await changeCreatorPasscode(newCreatorPasscode.trim());
    setCreatorSaving(false);
    if (!res.ok) {
      setCreatorMsg({ text: res.error || 'Could not update creator passcode.', tone: 'error' });
      return;
    }
    setNewCreatorPasscode('');
    setConfirmCreatorPasscode('');
    setCreatorMsg({ text: 'Creator passcode updated. Active creator sessions signed out.', tone: 'success' });
    onNotify?.('Creator passcode updated', 'success');
  };

  const handleCopySnippet = async () => {
    try {
      await navigator.clipboard.writeText(ANDROID_KOTLIN_BRIDGE_SNIPPET);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      // Ignore clipboard errors
    }
  };

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900 dark:text-white">Browser &amp; Download Settings</h1>
        <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400">
          Configure appearance, default browsing mode, security policies, and Android native integration.
        </p>
      </div>

      {/* App Lock System (hidden in lock-free Android APK builds) */}
      {!isAppLockDisabled() && (
      <section className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-blue-50 dark:bg-blue-950/50 border border-blue-200/70 dark:border-blue-900 flex items-center justify-center text-blue-600 dark:text-blue-400 shrink-0">
              <Lock className="w-5 h-5" />
            </div>
            <div className="space-y-0.5">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">App Lock System</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {lockMode === 'env'
                  ? 'Active and managed by the server APP_LOCK_PASSCODE secret.'
                  : 'Active with server-side scrypt passcode protection.'}
              </p>
            </div>
          </div>
          {onLockNow && (
            <button
              type="button"
              onClick={() => void onLockNow()}
              className="min-h-[40px] px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 shrink-0 transition-colors"
            >
              <Lock className="w-3.5 h-3.5" />
              <span>Lock App Now</span>
            </button>
          )}
        </div>

        {lockMode !== 'env' && (
          <form onSubmit={handleChangePasscode} className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-3">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200">
              <KeyRound className="w-3.5 h-3.5 text-slate-500" />
              <span>Change Lock Passcode</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <input
                type="password"
                value={currentPasscode}
                onChange={(e) => setCurrentPasscode(e.target.value)}
                autoComplete="current-password"
                placeholder="Current passcode"
                className="min-h-[40px] px-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
              />
              <input
                type="password"
                value={newPasscode}
                onChange={(e) => setNewPasscode(e.target.value)}
                autoComplete="new-password"
                placeholder="New passcode (min 4)"
                className="min-h-[40px] px-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
              />
              <input
                type="password"
                value={confirmPasscode}
                onChange={(e) => setConfirmPasscode(e.target.value)}
                autoComplete="new-password"
                placeholder="Confirm new passcode"
                className="min-h-[40px] px-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs">
                {passcodeMsg && (
                  <span className={passcodeMsg.tone === 'success' ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}>
                    {passcodeMsg.text}
                  </span>
                )}
              </div>
              <button
                type="submit"
                disabled={passcodeSaving}
                className="min-h-[38px] px-4 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors"
              >
                {passcodeSaving ? 'Updating...' : 'Update Passcode'}
              </button>
            </div>
          </form>
        )}

        <form onSubmit={handleChangeCreatorPasscode} className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200">
              <KeyRound className="w-3.5 h-3.5 text-sky-500" />
              <span>Change Studio-Only Creator Passcode</span>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Creator passcode unlocks only Animation Studio, SVGA Studio (file upload), and SVGA Checker (file upload) with no browser, search, or URL tools. Can also be overridden via <code className="font-mono">APP_CREATOR_PASSCODE</code> in Secrets.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <input
              type="password"
              value={newCreatorPasscode}
              onChange={(e) => setNewCreatorPasscode(e.target.value)}
              autoComplete="new-password"
              placeholder="New creator passcode (min 4)"
              className="min-h-[40px] px-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
            />
            <input
              type="password"
              value={confirmCreatorPasscode}
              onChange={(e) => setConfirmCreatorPasscode(e.target.value)}
              autoComplete="new-password"
              placeholder="Confirm new creator passcode"
              className="min-h-[40px] px-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs">
              {creatorMsg && (
                <span className={creatorMsg.tone === 'success' ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}>
                  {creatorMsg.text}
                </span>
              )}
            </div>
            <button
              type="submit"
              disabled={creatorSaving}
              className="min-h-[38px] px-4 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors"
            >
              {creatorSaving ? 'Updating...' : 'Update Creator Passcode'}
            </button>
          </div>
        </form>
      </section>
      )}

      {/* Appearance */}
      <section className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-4">
        <div className="space-y-0.5">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Appearance</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">Select Light, Dark, or match your device theme.</p>
        </div>

        <div className="grid grid-cols-3 gap-2.5">
          {(
            [
              { id: 'light', label: 'Light', icon: Sun },
              { id: 'dark', label: 'Dark', icon: Moon },
              { id: 'system', label: 'System', icon: Monitor },
            ] as const
          ).map((opt) => {
            const Icon = opt.icon;
            const active = settings.theme === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => onUpdateSettings({ theme: opt.id })}
                className={`min-h-[48px] px-4 py-2.5 rounded-xl border text-xs font-semibold flex items-center justify-center gap-2 transition-colors ${
                  active
                    ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                    : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300'
                }`}
              >
                <Icon className="w-4 h-4" />
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Browsing & Download Preferences */}
      <section className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-5">
        <div className="space-y-2">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Default Website Viewer Mode</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            By default, pressing Go opens the actual website (and shows an honest policy notice with Open Full Website when a site blocks iframe embedding). Reader &amp; Media stays an optional tab.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
            {(
              [
                { id: 'embedded', label: 'Actual Website (Recommended)' },
                { id: 'auto', label: 'Auto (Actual Website)' },
                { id: 'reader', label: 'Reader & Media' },
              ] as const
            ).map((mode) => (
              <button
                key={mode.id}
                type="button"
                onClick={() => onUpdateSettings({ defaultViewMode: mode.id })}
                className={`min-h-[44px] px-3.5 py-2 rounded-xl border text-xs font-medium transition-colors ${
                  settings.defaultViewMode === mode.id
                    ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-semibold'
                    : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300'
                }`}
              >
                {mode.label}
              </button>
            ))}
          </div>
        </div>

        <div className="pt-4 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-slate-900 dark:text-white">Auto-save completed downloads</p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Automatically trigger browser file saving as soon as a web download reaches 100%.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.autoSaveCompleted}
            onClick={() => onUpdateSettings({ autoSaveCompleted: !settings.autoSaveCompleted })}
            className={`w-12 h-7 rounded-full transition-colors p-1 shrink-0 ${
              settings.autoSaveCompleted ? 'bg-blue-600' : 'bg-slate-300 dark:bg-slate-700'
            }`}
          >
            <span
              className={`block w-5 h-5 rounded-full bg-white shadow-sm transition-transform ${
                settings.autoSaveCompleted ? 'translate-x-5' : 'translate-x-0'
              }`}
            />
          </button>
        </div>
      </section>

      {/* Android Native DownloadManager Integration */}
      <section className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-slate-700 dark:text-slate-200 shrink-0">
              <Smartphone className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Android Native DownloadManager Bridge
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Current runtime: <span className="font-medium text-slate-800 dark:text-slate-200">{androidEnv.platformInfo}</span>
              </p>
            </div>
          </div>
          <span
            className={`text-xs font-semibold ${
              androidEnv.bridgeConnected
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-slate-600 dark:text-slate-400'
            }`}
          >
            {androidEnv.bridgeConnected ? 'Native Bridge Connected' : 'Web Streaming Fallback Active'}
          </span>
        </div>

        <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
          When hosted inside an Android WebView with <code className="font-mono text-slate-800 dark:text-slate-200">window.AndroidDownloader</code> attached, authorized downloads route automatically to Android&apos;s native <code className="font-mono text-slate-800 dark:text-slate-200">DownloadManager</code> for background transfer, notification tray progress, and saving into <code className="font-mono text-slate-800 dark:text-slate-200">Environment.DIRECTORY_DOWNLOADS</code>. In standard browsers, the app uses streaming <code className="font-mono text-slate-800 dark:text-slate-200">fetch()</code> with HTTP byte-range pause and resume.
        </p>

        <div className="rounded-xl bg-slate-950 text-slate-100 border border-slate-800 overflow-hidden">
          <div className="flex items-center justify-between px-3.5 py-2 border-b border-slate-800 text-xs text-slate-400">
            <span className="font-mono">AndroidDownloadBridge.kt</span>
            <button
              type="button"
              onClick={handleCopySnippet}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-200 hover:text-white"
            >
              {copiedCode ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedCode ? 'Copied' : 'Copy Kotlin'}</span>
            </button>
          </div>
          <pre className="p-3.5 text-[11px] leading-relaxed font-mono overflow-x-auto text-slate-200">
            {ANDROID_KOTLIN_BRIDGE_SNIPPET}
          </pre>
        </div>
      </section>

      {/* Security & Compliance Summary */}
      <section className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-2.5">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Security &amp; Policy Safeguards</h2>
        </div>
        <ul className="text-xs text-slate-600 dark:text-slate-400 space-y-1.5 list-disc pl-5">
          <li>Only <code className="font-mono">http://</code> and <code className="font-mono">https://</code> destinations are accepted; private network, loopback, and metadata addresses are blocked.</li>
          <li>Redirects are re-validated at every hop, filenames are sanitized, and downloaded streams set <code className="font-mono">X-Content-Type-Options: nosniff</code> and attachment headers.</li>
          <li>Websites using <code className="font-mono">X-Frame-Options</code>, CSP <code className="font-mono">frame-ancestors</code>, authentication, DRM, or access controls are respected without bypass.</li>
        </ul>
      </section>
    </div>
  );
}
