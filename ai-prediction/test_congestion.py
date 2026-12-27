"""Run from ai-prediction with python -m unittest test_congestion."""
import unittest
from unittest.mock import patch

import numpy as np

import api
import congestion_predictor as predictor


class CongestionTests(unittest.TestCase):
    def setUp(self):
        self.model = predictor._load_model()

    def test_fleet_snapshot_uses_one_inference(self):
        with patch.object(self.model, "predict_proba", wraps=self.model.predict_proba) as infer:
            status = api.lanes_status()
            infer.assert_called_once()
            features = infer.call_args.args[0]

        lanes = status["lanes"]
        self.assertEqual(len(features), api.NUM_LANES)
        self.assertEqual([lane["lane_id"] for lane in lanes], list(range(1, api.NUM_LANES + 1)))
        self.assertEqual([lane["num_drones"] for lane in lanes], features["num_drones"].tolist())
        self.assertEqual([lane["is_congested"] for lane in lanes], self.model.predict(features).tolist())
        levels = [lane["congestion_level"] for lane in lanes]
        self.assertEqual(status["summary"], {k: levels.count(k) for k in ("low", "medium", "high")})

    def test_batch_preserves_order_labels_and_thresholds(self):
        requests = [
            api.CongestionInput(
                lane_id=lane, num_drones=2, hour=hour, day_of_week=day,
                distance_km=1, payload_kg=1, wind_speed=4, temperature=24,
                visibility_km=10, battery_level=90,
            )
            for lane, hour, day in [(5, 9, 6), (3, 2, 3), (5, 12, 1)]
        ]
        probabilities = np.array([[0.5, 0.5], [0.45, 0.55], [0.4, 0.6]])
        with patch.object(self.model, "predict_proba", return_value=probabilities) as infer:
            results = api.congestion_batch_endpoint(requests)["predictions"]
            infer.assert_called_once()
            features = infer.call_args.args[0]
            self.assertEqual(features["is_peak_hour"].tolist(), [1, 0, 1])
            self.assertEqual(features["is_weekday"].tolist(), [0, 1, 1])
        self.assertEqual([r["lane_id"] for r in results], [5, 3, 5])
        self.assertEqual([r["is_congested"] for r in results], [False, True, True])
        self.assertEqual([r["congestionLevel"] for r in results], ["medium", "medium", "high"])
        self.assertEqual([r["confidence"] for r in results], [0.5, 0.55, 0.6])

    def test_empty_batch_skips_model(self):
        with patch.object(self.model, "predict_proba") as infer:
            self.assertEqual(api.congestion_batch_endpoint([])["predictions"], [])
            infer.assert_not_called()
