import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ThemeProvider } from '../context/ThemeContext';
import type { UsePushNotificationsResult } from '../hooks/usePushNotifications';

const mockPush = vi.hoisted((): { state: UsePushNotificationsResult } => ({
  state: {
    status: 'unsubscribed',
    busy: false,
    error: null,
    subscribe: vi.fn().mockResolvedValue(undefined),
    unsubscribe: vi.fn().mockResolvedValue(undefined),
    clearError: vi.fn(),
  },
}));

vi.mock('../hooks/usePushNotifications', () => ({
  usePushNotifications: () => mockPush.state,
}));

import { SettingsMenu } from './SettingsMenu';

function renderSettingsMenu() {
  return render(
    <ThemeProvider>
      <SettingsMenu />
    </ThemeProvider>,
  );
}

describe('SettingsMenu', () => {
  beforeEach(() => {
    localStorage.clear();
    mockPush.state = {
      status: 'unsubscribed',
      busy: false,
      error: null,
      subscribe: vi.fn().mockResolvedValue(undefined),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
      clearError: vi.fn(),
    };
  });

  it('opens popover and switches theme via segmented buttons', () => {
    renderSettingsMenu();
    const trigger = screen.getByTestId('settings-menu-trigger');
    expect(trigger).toHaveAttribute('aria-label', 'Settings');
    expect(screen.queryByTestId('push-active-dot')).toBeNull();

    fireEvent.click(trigger);

    const systemBtn = screen.getByTestId('theme-option-system');
    const lightBtn = screen.getByTestId('theme-option-light');
    const darkBtn = screen.getByTestId('theme-option-dark');

    expect(systemBtn).toHaveAttribute('aria-pressed', 'true');
    expect(lightBtn).toHaveAttribute('aria-pressed', 'false');
    expect(darkBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(darkBtn);
    expect(darkBtn).toHaveAttribute('aria-pressed', 'true');
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    fireEvent.click(lightBtn);
    expect(lightBtn).toHaveAttribute('aria-pressed', 'true');
    expect(document.documentElement.classList.contains('light')).toBe(true);

    fireEvent.click(systemBtn);
    expect(systemBtn).toHaveAttribute('aria-pressed', 'true');
  });

  it('hides the Notifications section when push status is disabled', () => {
    mockPush.state.status = 'disabled';
    renderSettingsMenu();
    fireEvent.click(screen.getByTestId('settings-menu-trigger'));

    expect(screen.queryByText('Notifications')).toBeNull();
    expect(screen.queryByTestId('push-alerts-switch')).toBeNull();
  });

  it('invokes subscribe() on click when unsubscribed and unsubscribe() when subscribed', () => {
    const { rerender } = renderSettingsMenu();
    fireEvent.click(screen.getByTestId('settings-menu-trigger'));

    const toggle = screen.getByTestId('push-alerts-switch');
    expect(toggle).toHaveAttribute('role', 'switch');
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(toggle);
    expect(mockPush.state.subscribe).toHaveBeenCalledTimes(1);

    mockPush.state = {
      ...mockPush.state,
      status: 'subscribed',
    };
    rerender(
      <ThemeProvider>
        <SettingsMenu />
      </ThemeProvider>,
    );

    expect(screen.getByTestId('push-active-dot')).toBeInTheDocument();
    const subscribedToggle = screen.getByTestId('push-alerts-switch');
    expect(subscribedToggle).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(subscribedToggle);
    expect(mockPush.state.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('disables the switch while pending or busy', () => {
    mockPush.state.status = 'pending';
    renderSettingsMenu();
    fireEvent.click(screen.getByTestId('settings-menu-trigger'));
    expect(screen.getByTestId('push-alerts-switch')).toBeDisabled();
  });

  it('renders platform guidance for ios-needs-install, denied, and unsupported states', () => {
    const cases: ['ios-needs-install' | 'denied' | 'unsupported', RegExp][] = [
      ['ios-needs-install', /Add to Home Screen/i],
      ['denied', /blocked in your browser settings/i],
      ['unsupported', /not|aren't supported/i],
    ];

    for (const [status, pattern] of cases) {
      mockPush.state = { ...mockPush.state, status };
      const { unmount } = renderSettingsMenu();
      fireEvent.click(screen.getByTestId('settings-menu-trigger'));
      expect(screen.queryByTestId('push-alerts-switch')).toBeNull();
      expect(screen.getByTestId('push-status-guidance')).toHaveTextContent(pattern);
      unmount();
    }
  });

  it('displays inline error alert when error is present and clears it on close', () => {
    mockPush.state.error = 'Alerts are currently at capacity. Try again later.';
    renderSettingsMenu();
    const trigger = screen.getByTestId('settings-menu-trigger');
    fireEvent.click(trigger);
    expect(screen.getByRole('alert')).toHaveTextContent(/at capacity/i);
    expect(mockPush.state.clearError).not.toHaveBeenCalled();

    fireEvent.click(trigger);
    expect(mockPush.state.clearError).toHaveBeenCalledTimes(1);
  });
});
