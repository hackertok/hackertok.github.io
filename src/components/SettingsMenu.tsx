import { memo, useId } from 'react';
import { Bell, Moon, Settings2, Sun, SunMoon } from 'lucide-react';
import { useTheme } from '../hooks/useTheme';
import { usePushNotifications } from '../hooks/usePushNotifications';
import { Button, Popover, PopoverContent, PopoverTrigger } from './ui';
import type { ThemeMode } from '../types';

const THEME_OPTIONS: readonly {
  value: ThemeMode;
  label: string;
  Icon: typeof SunMoon;
}[] = [
  { value: 'system', label: 'System', Icon: SunMoon },
  { value: 'light', label: 'Light', Icon: Sun },
  { value: 'dark', label: 'Dark', Icon: Moon },
];

export const SettingsMenu = memo(function SettingsMenu() {
  const { mode, setMode } = useTheme();
  const { status, busy, error, subscribe, unsubscribe, clearError } = usePushNotifications();
  const alertsLabelId = useId();
  const alertsDescId = useId();

  const isSubscribed = status === 'subscribed';
  const showNotifications = status !== 'disabled';
  const canTogglePush =
    status === 'subscribed' || status === 'unsubscribed' || status === 'pending';

  // Invoke subscribe() synchronously inside the native button onClick handler
  // so iOS/Safari preserves transient user activation for PushManager.subscribe().
  const handleToggleAlerts = () => {
    if (status === 'pending' || busy) return;
    if (isSubscribed) {
      void unsubscribe();
    } else {
      void subscribe();
    }
  };

  return (
    <Popover
      onOpenChange={(open) => {
        if (!open) clearError();
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Settings"
          title="Settings"
          data-testid="settings-menu-trigger"
          className="relative rounded-full text-muted-foreground"
        >
          <Settings2 aria-hidden className="size-5" />
          {isSubscribed && (
            <span
              aria-hidden="true"
              data-testid="push-active-dot"
              className="absolute top-1.5 right-1.5 size-2 rounded-full bg-accent ring-2 ring-card"
            />
          )}
        </Button>
      </PopoverTrigger>

      <PopoverContent
        align="end"
        sideOffset={10}
        aria-label="Settings"
        data-testid="settings-menu-content"
        className="space-y-3"
      >
        <section className="space-y-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Appearance
          </h2>
          <div
            role="group"
            aria-label="Theme"
            className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-background p-1"
          >
            {THEME_OPTIONS.map(({ value, label, Icon }) => {
              const active = mode === value;
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setMode(value)}
                  data-testid={`theme-option-${value}`}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? 'bg-accent text-accent-foreground shadow-pill-glow'
                      : 'text-foreground hover:bg-muted active:bg-muted'
                  }`}
                >
                  <Icon aria-hidden className="size-3.5" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
        </section>

        {showNotifications && (
          <section className="space-y-2 border-t border-border pt-3">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              <Bell aria-hidden className="size-3.5" />
              Notifications
            </h2>

            {canTogglePush ? (
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div
                    id={alertsLabelId}
                    className="text-sm font-medium text-foreground"
                  >
                    1,000+ point stories
                  </div>
                  <p
                    id={alertsDescId}
                    className="text-xs text-muted-foreground"
                  >
                    Native alert when an HN post hits 1,000 points
                  </p>
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={isSubscribed}
                  aria-labelledby={alertsLabelId}
                  aria-describedby={alertsDescId}
                  disabled={status === 'pending' || busy}
                  onClick={handleToggleAlerts}
                  data-testid="push-alerts-switch"
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors disabled:pointer-events-none disabled:opacity-50 ${
                    isSubscribed
                      ? 'border-accent bg-accent'
                      : 'border-muted-foreground bg-muted'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none block size-5 rounded-full shadow-sm transition-[transform,background-color] ${
                      isSubscribed
                        ? 'translate-x-5 bg-white'
                        : 'translate-x-0.5 bg-muted-foreground'
                    }`}
                  />
                </button>
              </div>
            ) : status === 'ios-needs-install' ? (
              <p
                data-testid="push-status-guidance"
                className="text-xs leading-relaxed text-muted-foreground"
              >
                To enable 1,000+ point alerts on iPhone or iPad, tap Share → Add
                to Home Screen, then open HackerTok from your Home Screen.
              </p>
            ) : status === 'denied' ? (
              <p
                data-testid="push-status-guidance"
                className="text-xs leading-relaxed text-muted-foreground"
              >
                Notifications are blocked in your browser settings. Allow
                notifications for this site to enable 1,000+ point alerts.
              </p>
            ) : (
              <p
                data-testid="push-status-guidance"
                className="text-xs leading-relaxed text-muted-foreground"
              >
                Push notifications aren&apos;t supported in this browser.
              </p>
            )}

            {error && (
              <p
                role="alert"
                data-testid="push-error"
                className="text-xs font-medium text-destructive"
              >
                {error}
              </p>
            )}
          </section>
        )}
      </PopoverContent>
    </Popover>
  );
});
