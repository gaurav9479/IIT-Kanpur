"""
congestion_predictor.py
Loads congestion_model.pkl and predicts if a drone lane is congested.
"""

import os
import warnings
import pandas as pd
import joblib
from config import MODEL_PATH, PEAK_HOURS, CONGESTION_THRESHOLD

warnings.filterwarnings("ignore")

_model = None

def _load_model():
    global _model
    if _model is None:
        if not os.path.exists(MODEL_PATH):
            raise FileNotFoundError(f"ERROR: {MODEL_PATH} not found.")
        _model = joblib.load(MODEL_PATH)
        print(f"[Congestion] Model loaded — {len(_model.estimators_)} trees")
    return _model

def predict_congestion(
    lane_id, hour, num_drones, payload_kg, wind_speed,
    distance_km, temperature, visibility_km, day_of_week,
    battery_level, drone_speed_kmh=40.0, hub_distance_km=1.0,
):
    return predict_congestion_batch([{
        "lane_id": lane_id, "hour": hour, "num_drones": num_drones,
        "payload_kg": payload_kg, "wind_speed": wind_speed,
        "distance_km": distance_km, "temperature": temperature,
        "visibility_km": visibility_km, "day_of_week": day_of_week,
        "battery_level": battery_level, "drone_speed_kmh": drone_speed_kmh,
        "hub_distance_km": hub_distance_km,
    }])[0]


def predict_congestion_batch(rows):
    """Return one result per input row, in order, with one forest traversal."""
    if not rows:
        return []

    model = _load_model()
    features = pd.DataFrame(rows)
    features["is_peak_hour"] = features["hour"].isin(PEAK_HOURS).astype(int)
    features["is_weekday"] = (features["day_of_week"] < 5).astype(int)
    probabilities = model.predict_proba(features[model.feature_names_in_])

    predictions = model.classes_[probabilities.argmax(axis=1)]
    results = []
    for prediction, probability in zip(predictions, probabilities[:, 1]):
        level = "high" if probability >= CONGESTION_THRESHOLD else (
            "medium" if probability >= 0.3 else "low"
        )
        results.append({
            "is_congested": bool(prediction),
            "confidence": round(float(probability), 3),
            "congestion_level": level,
        })
    return results


if __name__ == "__main__":
    r = predict_congestion(
        lane_id=3, hour=18, num_drones=5, payload_kg=4.0,
        wind_speed=25.0, distance_km=2.0, temperature=35.0,
        visibility_km=5.0, day_of_week=1, battery_level=40.0
    )
    print(r)