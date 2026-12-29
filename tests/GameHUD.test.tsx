// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { GameHUD } from '../src/components/GameHUD.tsx';
import { INITIAL_HUD } from '../src/store/useGameStore.ts';

function renderHud(overrides: Partial<React.ComponentProps<typeof GameHUD>> = {}) {
  const props: React.ComponentProps<typeof GameHUD> = {
    hud: { ...INITIAL_HUD, status: 'GAME_OVER', score: 1240, armor: 0 },
    isMobileMode: false,
    autoAccelerate: false,
    tiltEnabled: false,
    hapticsEnabled: true,
    authUser: {
      id: 1,
      username: 'TestRacer',
      avatar: null,
      isFounder: false,
      credits: 400,
    },
    scoreSaved: false,
    scoreError: null,
    scoreErrorCode: null,
    isOffline: false,
    lastSettlement: null,
    raceFeed: [],
    isMuted: false,
    onToggleMute: vi.fn(),
    onToggleAutoAccelerate: vi.fn(),
    onToggleTilt: vi.fn(),
    onToggleHaptics: vi.fn(),
    onPause: vi.fn(),
    onResume: vi.fn(),
    onRestart: vi.fn(),
    onMainMenu: vi.fn(),
    onOpenLeaderboard: vi.fn(),
    onRetrySaveScore: vi.fn(),
    onOpenAuthForScore: vi.fn(),
    onOpenHelp: vi.fn(),
    onTouchInput: vi.fn(),
    ...overrides,
  };
  return {
    props,
    ...render(<GameHUD {...props} />),
  };
}

describe('GameHUD', () => {
  afterEach(() => {
    cleanup();
  });

  it('hides Retry button on non-retryable run errors and displays it on transient server errors', () => {
    const { props, rerender } = renderHud({
      scoreError: 'This run was superseded by a newer run or tab, so it was marked unranked.',
      scoreErrorCode: 'RUN_TOKEN_REPLACED',
    });

    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByRole('button', { name: 'View Board' })).toBeTruthy();

    // UPGRADES_MISMATCH is also non-retryable
    rerender(
      <GameHUD
        {...props}
        scoreError="Garage upgrades changed while racing."
        scoreErrorCode="UPGRADES_MISMATCH"
      />
    );
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();

    // SERVER_ERROR shows Retry and invokes onRetrySaveScore
    rerender(
      <GameHUD
        {...props}
        scoreError="Could not reach leaderboard server."
        scoreErrorCode="SERVER_ERROR"
      />
    );
    const retryBtn = screen.getByRole('button', { name: 'Retry' });
    fireEvent.click(retryBtn);
    expect(props.onRetrySaveScore).toHaveBeenCalledTimes(1);
  });

  it('shows offline guest indicator and pause dialog actions properly', () => {
    const { props, rerender } = renderHud({
      authUser: null,
      isOffline: true,
    });
    expect(screen.getByText('Playing Offline · Guest Mode')).toBeTruthy();

    rerender(
      <GameHUD
        {...props}
        hud={{ ...INITIAL_HUD, status: 'PAUSED', sector: 2, distanceKm: 1.45 }}
      />
    );
    expect(screen.getByText('Race Paused')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(props.onResume).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Main Menu' }));
    expect(props.onMainMenu).toHaveBeenCalledTimes(1);
  });
});
