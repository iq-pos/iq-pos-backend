const express = require('express');
const router = express.Router();
const { attachUser } = require('../middleware/attachUser');
const { requireAuth } = require('../middleware/requireAuth');
const { requireAdmin } = require('../middleware/requireAdmin');
const {
  getLocations,
  getLocationById,
  getLocationCoordinates,
  createLocation,
  updateLocation,
  updateLocationCoordinates,
  updateLocationStatus,
  setDefaultLocation,
  deleteLocation,
} = require('../controllers/locationController');

router.use(attachUser);

router.get('/', getLocations);
router.get('/:id/coordinates', getLocationCoordinates);
router.get('/:id', getLocationById);
router.post('/', requireAuth, requireAdmin, createLocation);
router.put('/:id/coordinates', requireAuth, requireAdmin, updateLocationCoordinates);
router.patch('/:id/coordinates', requireAuth, requireAdmin, updateLocationCoordinates);
router.put('/:id', requireAuth, requireAdmin, updateLocation);
router.patch('/:id/status', requireAuth, requireAdmin, updateLocationStatus);
router.patch('/:id/default', requireAuth, requireAdmin, setDefaultLocation);
router.delete('/:id', requireAuth, requireAdmin, deleteLocation);

module.exports = router;
