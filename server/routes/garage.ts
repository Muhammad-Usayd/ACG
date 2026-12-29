import { Router } from 'express';
import { AuthenticatedRequest, requireAuth } from '../auth.ts';
import {
  findUserById,
  getFullUserPayload,
  purchaseUserUpgrade,
  saveUserGarageCosmetics,
  saveUserSettings,
  unlockUserCar,
} from '../db.ts';
import { SoloGameMode, UpgradeKey } from '../../src/game/progression.ts';
import { CarCustomization, VALID_CAR_IDS } from '../../src/game/vehicles.ts';

export function createGarageRouter(): Router {
  const router = Router();

  router.get('/career', requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const dbUser = req.dbUser ?? (await findUserById(req.user.id));
      if (!dbUser) {
        res.status(401).json({ error: 'Account not found.' });
        return;
      }
      const userPayload = await getFullUserPayload(dbUser);
      res.json({
        credits: userPayload.credits,
        careerXp: userPayload.careerXp,
        stats: userPayload.stats,
        garage: userPayload.garage,
        missions: userPayload.missions,
        modeBestScores: userPayload.modeBestScores,
        isGrandmaster: userPayload.isGrandmaster,
        isFounder: userPayload.isFounder,
      });
    } catch (err) {
      console.error('Career fetch error:', err);
      res.status(500).json({ error: 'Unable to load driver career right now.' });
    }
  });

  router.post('/garage', requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const selectedCar =
        typeof req.body?.selectedCar === 'string' && VALID_CAR_IDS.has(req.body.selectedCar)
          ? req.body.selectedCar
          : 'apex';
      const customizations =
        req.body?.customizations &&
        typeof req.body.customizations === 'object' &&
        !Array.isArray(req.body.customizations)
          ? (req.body.customizations as Record<string, CarCustomization>)
          : {};

      const updatedGarage = await saveUserGarageCosmetics(
        req.user.id,
        selectedCar,
        customizations
      );
      if (!updatedGarage) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }
      res.json({ garage: updatedGarage });
    } catch (err) {
      console.error('Garage sync error:', err);
      res.status(500).json({ error: 'Unable to sync garage right now.' });
    }
  });

  router.post('/garage/upgrade', requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const carSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
      const upgradeKey =
        typeof req.body?.upgradeKey === 'string'
          ? (req.body.upgradeKey as UpgradeKey)
          : ('' as UpgradeKey);
      const outcome = await purchaseUserUpgrade(req.user.id, carSpec, upgradeKey);
      if (outcome.ok === false) {
        res.status(outcome.status).json({ error: outcome.error });
        return;
      }
      res.json({ credits: outcome.credits, garage: outcome.garage });
    } catch (err) {
      console.error('Upgrade purchase error:', err);
      res.status(500).json({ error: 'Unable to purchase upgrade right now.' });
    }
  });

  router.post('/garage/unlock', requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const carSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
      const outcome = await unlockUserCar(req.user.id, carSpec);
      if (outcome.ok === false) {
        res.status(outcome.status).json({ error: outcome.error });
        return;
      }
      res.json({
        credits: outcome.credits,
        garage: outcome.garage,
        modeBestScores: outcome.modeBestScores,
        isGrandmaster: outcome.isGrandmaster,
      });
    } catch (err) {
      console.error('Vehicle unlock error:', err);
      res.status(500).json({ error: 'Unable to unlock vehicle right now.' });
    }
  });

  router.post('/settings', requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const settings = await saveUserSettings(req.user.id, {
        soloMode:
          typeof req.body?.soloMode === 'string' ? (req.body.soloMode as SoloGameMode) : undefined,
        isMuted: req.body?.isMuted,
        autoAccelerate: req.body?.autoAccelerate,
        tiltEnabled: req.body?.tiltEnabled,
        hapticsEnabled: req.body?.hapticsEnabled,
        ghostEnabled: req.body?.ghostEnabled,
      });
      res.json({ settings });
    } catch (err) {
      console.error('Settings sync error:', err);
      res.status(500).json({ error: 'Unable to save settings right now.' });
    }
  });

  return router;
}
