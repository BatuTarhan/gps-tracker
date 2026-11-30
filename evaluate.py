"""
Extra task: how good is the availability forecast?

Replays the dublinbikes history in Firestore (bikes_snapshots). At every snapshot and for
every station it predicts the bike count 5, 10 and 15 minutes ahead in two ways:

    trend     the method the live system uses: least-squares slope over the last
              30 minutes (at least 5 points, otherwise 0), clamped to [0, capacity]
    baseline  "the count stays the same"

and compares both with the count that was actually observed at that time.

Usage:
    python evaluate.py --key serviceAccount.json --days 3 --out eval
    python evaluate.py --counts eval/counts.csv --out eval      # reuse the saved data, no Firestore reads

Writes eval/counts.csv (station counts over time), eval/forecast_accuracy.png and prints a summary.
Each snapshot is one Firestore read, so 3 days is about 4,300 reads (the free limit is 50,000 a day).
"""

import argparse
import os
import time

import matplotlib.pyplot as plt
import numpy as np
import pandas as pd

WINDOW = "30min"            # same window as TREND_WINDOW_S in Code.gs
MIN_POINTS = 5              # same as TREND_MIN_POINTS in Code.gs
HORIZONS_MIN = [5, 10, 15]  # how far ahead to predict (typical walk to a station)
TOLERANCE = pd.Timedelta("2min")   # the observed count must be at most this old at the target time
BIKE_THRESHOLD = 0.5        # a predicted count of 0.5 or more rounds to "at least one bike" (as in Code.gs)


def fetch(key, days):
    """bikes_snapshots from the last `days` days -> (counts, capacity)."""
    import firebase_admin
    from firebase_admin import credentials, firestore
    from google.cloud.firestore_v1.base_query import FieldFilter

    firebase_admin.initialize_app(credentials.Certificate(key))
    db = firestore.client()
    since = pd.Timestamp.now(tz="UTC") - pd.Timedelta(days=days)
    rows = {}
    for d in db.collection("bikes_snapshots").where(
            filter=FieldFilter("fetchedAt", ">=", since.to_pydatetime())).stream():
        s = d.to_dict()
        rows[pd.Timestamp(s["gbfsLastUpdated"])] = {sid: st.get("bikes") for sid, st in s["stations"].items()}
    counts = pd.DataFrame.from_dict(rows, orient="index").sort_index()
    info = db.collection("bike_stations").document("info").get().to_dict() or {}
    capacity = pd.Series({sid: st.get("capacity") for sid, st in info.get("stations", {}).items()},
                         name="capacity")
    return counts, capacity


def rolling_slope(counts, window=WINDOW):
    """Least-squares slope (bikes/min) of each station over the trailing window,
    from rolling sums: slope = (n*Sty - St*Sy) / (n*Stt - St^2)."""
    # minutes since the start of the data (keeps the numbers small, so no rounding trouble)
    t = (counts.index - counts.index[0]).total_seconds().to_numpy() / 60
    t = pd.DataFrame(np.repeat(t[:, None], counts.shape[1], axis=1),
                     index=counts.index, columns=counts.columns)
    t = t.where(counts.notna())                 # only times where the station reported a count
    roll = lambda df: df.rolling(window).sum()
    n = counts.notna().astype(float).rolling(window).sum()
    st, sy, sty, stt = roll(t), roll(counts), roll(t * counts), roll(t * t)
    den = n * stt - st ** 2
    slope = (n * sty - st * sy) / den.where(den > 1e-9)
    slope = slope.fillna(0.0)                   # all points at one time -> no trend, as in slope_
    return slope.where(n >= MIN_POINTS, 0.0)    # too little history -> rate 0, as in stationRates_


def evaluate(counts, capacity, window=WINDOW, damping=1.0):
    """damping scales the slope (1 = the live system); used by --variants to compare settings."""
    slope = rolling_slope(counts, window) * damping
    cap = capacity.reindex(counts.columns).fillna(counts.max())   # unknown capacity -> observed max
    results = []
    for h in HORIZONS_MIN:
        actual = counts.reindex(counts.index + pd.Timedelta(minutes=h),
                                method="ffill", tolerance=TOLERANCE)
        actual.index = counts.index
        trend = (counts + slope * h).clip(lower=0, upper=cap, axis=1)
        base = counts
        ok = actual.notna() & counts.notna()
        frame = pd.DataFrame({
            "time":     np.repeat(counts.index.to_numpy(), counts.shape[1]),
            "now":      counts.to_numpy().ravel(),
            "actual":   actual.to_numpy().ravel(),
            "trend":    trend.to_numpy().ravel(),
            "baseline": base.to_numpy().ravel(),
            "ok":       ok.to_numpy().ravel(),
        })
        frame = frame[frame["ok"]].drop(columns="ok")
        frame["horizon"] = h
        results.append(frame)
    return pd.concat(results, ignore_index=True)


def verdict(gain):
    if np.isnan(gain):
        return "n/a"
    return f"trend {abs(gain):.1%} {'better' if gain > 0 else 'worse'}"


def summarise(res):
    res = res.copy()
    res["err_trend"] = (res["trend"] - res["actual"]).abs()
    res["err_base"] = (res["baseline"] - res["actual"]).abs()
    res["changed"] = res["actual"] != res["now"]
    # the decision the app makes: is there at least one bike?
    has_bike = res["actual"] >= 1
    res["right_trend"] = (res["trend"] >= BIKE_THRESHOLD) == has_bike
    res["right_base"] = (res["baseline"] >= BIKE_THRESHOLD) == has_bike
    # the station ran out of bikes or got its first bike back within the horizon:
    # the baseline can never see this coming, the trend sometimes can
    res["flip"] = (res["now"] >= 1) != has_bike

    rows = []
    for h, g in res.groupby("horizon"):
        c = g[g["changed"]]
        rows.append({
            "horizon_min":            h,
            "cases":                  len(g),
            "MAE_trend":              g["err_trend"].mean(),
            "MAE_baseline":           g["err_base"].mean(),
            "MAE_trend_changed":      c["err_trend"].mean(),
            "MAE_baseline_changed":   c["err_base"].mean(),
            "bike_or_not_trend":      g["right_trend"].mean(),
            "bike_or_not_baseline":   g["right_base"].mean(),
            "flips":                  int(g["flip"].sum()),
            "flips_caught_trend":     g.loc[g["flip"], "right_trend"].mean(),
        })
    table = pd.DataFrame(rows).set_index("horizon_min")
    print("=" * 72)
    print("FORECAST ACCURACY (bikes at a station h minutes ahead)")
    print(f"data: {res['time'].min()} -> {res['time'].max()}")
    print("=" * 72)
    for h, r in table.iterrows():
        gain = 1 - r["MAE_trend"] / r["MAE_baseline"] if r["MAE_baseline"] else float("nan")
        gain_c = 1 - r["MAE_trend_changed"] / r["MAE_baseline_changed"] if r["MAE_baseline_changed"] else float("nan")
        print(f"{h:>2} min ahead  ({int(r['cases']):,} predictions)")
        print(f"   mean abs error, all cases:        trend {r['MAE_trend']:.3f}   "
              f"baseline {r['MAE_baseline']:.3f}   ({verdict(gain)})")
        print(f"   mean abs error, count changed:    trend {r['MAE_trend_changed']:.3f}   "
              f"baseline {r['MAE_baseline_changed']:.3f}   ({verdict(gain_c)})")
        print(f"   'at least one bike' right:        trend {r['bike_or_not_trend']:.2%}   "
              f"baseline {r['bike_or_not_baseline']:.2%}")
        print(f"   station ran out / refilled:       {int(r['flips']):,} times, trend saw "
              f"{r['flips_caught_trend']:.1%} coming (baseline 0% by definition)")
    print("=" * 72)
    return res, table


def plot(res, table, out):
    fig, axes = plt.subplots(1, 3, figsize=(17, 4))

    ax = axes[0]
    x = np.arange(len(table))
    ax.bar(x - 0.2, table["MAE_baseline_changed"], 0.4, label="baseline (no change)", color="#999")
    ax.bar(x + 0.2, table["MAE_trend_changed"], 0.4, label="trend (30-min slope)", color="#2a7")
    ax.set_xticks(x, [f"{h} min" for h in table.index])
    ax.set_xlabel("Prediction horizon")
    ax.set_ylabel("Mean absolute error (bikes)")
    ax.set_title("Error when the count actually changed")
    ax.set_ylim(0, table[["MAE_baseline_changed", "MAE_trend_changed"]].max().max() * 1.35)
    ax.legend(loc="upper left")

    ax = axes[1]
    g = res[res["horizon"] == 10].copy()
    g["hour"] = pd.to_datetime(g["time"]).dt.tz_convert("Europe/Dublin").dt.hour
    by_hour = g.groupby("hour")[["err_base", "err_trend"]].mean()
    ax.plot(by_hour.index, by_hour["err_base"], marker="o", color="#999", label="baseline")
    ax.plot(by_hour.index, by_hour["err_trend"], marker="o", color="#2a7", label="trend")
    ax.set_xlabel("Hour of day (Dublin)")
    ax.set_ylabel("Mean absolute error (bikes)")
    ax.set_title("10 min ahead, by time of day")
    ax.legend()

    ax = axes[2]
    caught = table["flips_caught_trend"] * 100
    bars = ax.bar(x, caught, 0.5, color="#2a7")
    for b, v, n in zip(bars, caught, table["flips"]):
        ax.text(b.get_x() + b.get_width() / 2, v + 0.3, f"{v:.1f}%\nof {n:,}", ha="center", va="bottom", fontsize=9)
    ax.set_xticks(x, [f"{h} min" for h in table.index])
    ax.set_ylim(0, caught.max() * 1.4)
    ax.set_xlabel("Prediction horizon")
    ax.set_ylabel("Seen coming by the trend (%)")
    ax.set_title("Station ran out / refilled (baseline: 0%)")

    path = os.path.join(out, "forecast_accuracy.png")
    fig.savefig(path, dpi=150, bbox_inches="tight")
    plt.close(fig)
    print(f"saved {path}")


def compare_variants(counts, capacity):
    """Same metrics, 10 minutes ahead, for other trend windows and a damped (halved) slope."""
    print("\nVARIANTS, 10 min ahead (MAE when the count changed / 'at least one bike' right / flips caught)")
    for window in ["30min", "60min", "90min"]:
        for damping in [1.0, 0.5]:
            res = evaluate(counts, capacity, window, damping)
            res = res[res["horizon"] == 10]
            changed = res["actual"] != res["now"]
            has_bike = res["actual"] >= 1
            right = (res["trend"] >= BIKE_THRESHOLD) == has_bike
            flip = (res["now"] >= 1) != has_bike
            mae = (res["trend"] - res["actual"]).abs()[changed].mean()
            print(f"   window {window:>5}, slope x{damping:<3}:  {mae:.3f}   {right.mean():.2%}   {right[flip].mean():.1%}",
                  flush=True)


def main():
    parser = argparse.ArgumentParser(description="Evaluate the bike availability forecast")
    parser.add_argument("--key", help="Firebase service-account JSON key")
    parser.add_argument("--days", type=float, default=3, help="how many days of history to use")
    parser.add_argument("--counts", help="reuse a counts.csv saved by an earlier run instead of Firestore")
    parser.add_argument("--out", default="eval", help="output folder")
    parser.add_argument("--variants", action="store_true",
                        help="also compare other windows and a damped slope (slower)")
    args = parser.parse_args()
    os.makedirs(args.out, exist_ok=True)

    if args.counts:
        counts = pd.read_csv(args.counts, index_col=0, parse_dates=True)
        cap_path = os.path.join(os.path.dirname(args.counts), "capacity.csv")
        capacity = pd.read_csv(cap_path, index_col=0).iloc[:, 0] if os.path.exists(cap_path) else pd.Series(dtype=float)
        counts.columns = counts.columns.astype(str)
        capacity.index = capacity.index.astype(str)
    else:
        if not args.key:
            parser.error("give --key (to read Firestore) or --counts (to reuse saved data)")
        start = time.time()
        counts, capacity = fetch(args.key, args.days)
        print(f"read {len(counts):,} snapshots of {counts.shape[1]} stations in {time.time() - start:.0f} s")
        counts.to_csv(os.path.join(args.out, "counts.csv"))
        capacity.to_csv(os.path.join(args.out, "capacity.csv"))

    if len(counts) < 60:
        raise SystemExit("not enough snapshots to evaluate (need at least an hour)")
    res, table = summarise(evaluate(counts, capacity))
    plot(res, table, args.out)
    if args.variants:
        compare_variants(counts, capacity)


if __name__ == "__main__":
    main()