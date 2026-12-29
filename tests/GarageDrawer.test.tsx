// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { GarageDrawer } from '../src/components/GarageDrawer.tsx';
import { CAR_SPECS, getCarSpec, getCarUnlockCost } from '../src/game/vehicles.ts';

function renderGarage(overrides: Partial<React.ComponentProps<typeof GarageDrawer>> = {}) {
  const props: React.ComponentProps<typeof GarageDrawer> = {
    selectedCar: 'apex',
    unlockedCars: ['apex'],
    customizations: {},
    upgrades: {},
    credits: 2500,
    upgradingKey: null,
    upgradeError: null,
    unlockingCarId: null,
    unlockError: null,
    onSelectCar: vi.fn(),
    onUnlockCar: vi.fn(),
    onUpdateCustomization: vi.fn(),
    onResetCustomization: vi.fn(),
    onPurchaseUpgrade: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  return {
    props,
    ...render(<GarageDrawer {...props} />),
  };
}

describe('GarageDrawer', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders dialog semantics, unlocked count, and closes via Confirm Ride', () => {
    const { props } = renderGarage({ credits: 1250 });

    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(screen.getByText('Showroom & Tuning')).toBeTruthy();
    expect(screen.getByText(new RegExp(`1/${CAR_SPECS.length} Unlocked`))).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm Ride' }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('shows locked vehicle unlock CTA and triggers onUnlockCar when affordable', () => {
    const lockedSpec = CAR_SPECS.find((c) => c.id !== 'apex')!;
    const cost = getCarUnlockCost(lockedSpec.id);

    const { props, rerender } = renderGarage({
      credits: Math.max(0, cost - 10),
    });

    // Switch to the locked car's class if needed, then select the locked car card
    const lockedButton = screen.getByRole('button', { name: new RegExp(lockedSpec.name) });
    fireEvent.click(lockedButton);

    // Not selecting un-owned ride
    expect(props.onSelectCar).not.toHaveBeenCalled();

    const needBtn = screen.getByRole('button', {
      name: new RegExp(`Need ${cost.toLocaleString()} CR to Unlock`),
    });
    expect((needBtn as HTMLButtonElement).disabled).toBe(true);

    // Re-render with sufficient credits and unlock
    rerender(<GarageDrawer {...props} credits={cost + 500} />);
    const unlockBtn = screen.getByRole('button', {
      name: new RegExp(`Unlock ${lockedSpec.name}`),
    });
    expect((unlockBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(unlockBtn);
    expect(props.onUnlockCar).toHaveBeenCalledWith(lockedSpec.id);
  });

  it('triggers upgrade, speed limiter, paint customization, and reset callbacks for unlocked ride', () => {
    const { props } = renderGarage({
      credits: 5000,
      upgrades: {
        apex: { engine: 0, nitro: 3, tires: 0, armor: 0 },
      },
      customizations: {
        apex: { ...getCarSpec('apex').defaultCustomization, speedLimitKmh: 220 },
      },
    });

    // Stage 3 nitro shows Max Stage Installed
    expect(screen.getByText('Max Stage Installed')).toBeTruthy();

    // Purchase first available Stage 1 upgrade (Engine)
    const upgradeButtons = screen.getAllByRole('button', { name: /Upgrade ·/i });
    expect(upgradeButtons.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(upgradeButtons[0]);
    expect(props.onPurchaseUpgrade).toHaveBeenCalledWith('apex', 'engine');

    // Clear speed limiter via Max button
    fireEvent.click(screen.getByRole('button', { name: 'Max' }));
    expect(props.onUpdateCustomization).toHaveBeenCalledWith(
      'apex',
      expect.not.objectContaining({ speedLimitKmh: 220 })
    );

    // Paint swatch click updates customization
    fireEvent.click(screen.getByRole('button', { name: 'Paint Cobalt Pulse' }));
    expect(props.onUpdateCustomization).toHaveBeenCalledWith(
      'apex',
      expect.objectContaining({ paintColor: '#2563EB' })
    );

    // Reset Stock triggers reset callback
    fireEvent.click(screen.getByRole('button', { name: 'Reset Stock' }));
    expect(props.onResetCustomization).toHaveBeenCalledWith('apex');
  });
});
