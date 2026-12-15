"""FastAPI app for exoplanet_citation.

All endpoints under /api/. Read-only over the Postgres warehouse, with one
exception: POST /api/feedback, an isolated append-only write path for the
contact form (it never touches the nightly-overwritten catalog tables).
Deploys as Python serverless functions on Vercel; runnable locally with
`make api` (uvicorn on port 8000).

Endpoints:
  POST /api/feedback                              — contact / issue report (stored + emailed)
  GET /api/health                                 — pipeline health + freshness
  GET /api/stats                                  — top-level counts + breakdowns
  GET /api/discoveries/latest?days=30             — recent surfaced changes
  GET /api/discoveries/by-month/{yyyy-mm}         — historical month
  GET /api/planets?limit=50&offset=0&q=...        — paginated list
  GET /api/planets/{pl_name}                      — single planet detail
  GET /api/planets/{pl_name}/history              — all change events for a planet
  GET /api/planets/{pl_name}/host_star            — Gaia DR3 record for the host star
  GET /api/planets/{pl_name}/publications         — citation graph: papers linked to a planet
  GET /api/publications/{bibcode}                 — single publication + linked planets
  GET /api/authors/{author_name}/publications     — publications from the citation graph by author

OpenAPI / interactive docs:
  /docs      — Swagger UI
  /redoc     — ReDoc
  /openapi.json
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import urllib.request
from datetime import UTC, datetime, timedelta
from urllib.parse import unquote
from xml.etree import ElementTree as ET
from xml.etree.ElementTree import Element, SubElement

import psycopg
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Path, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from psycopg.rows import dict_row

from api.host_xyz import resolve_host_xyz
from api.models import (
    AtmosphereRow,
    AtmospheresResponse,
    AtmosphericMolecule,
    AtmosphericObservation,
    AuthorPlanet,
    AuthorResponse,
    BinaryCompanion,
    ChangeRecord,
    DerivedMeasurementRow,
    DerivedMeasurementsResponse,
    DiscoveriesResponse,
    DiscoveryPaper,
    FeedbackRequest,
    FeedbackResponse,
    FreshnessInfo,
    HealthResponse,
    HostStarGaia,
    InnerBinariesResponse,
    InnerBinaryRow,
    OrbitalGeometryRecord,
    PlanetAtmosphereResponse,
    PlanetDetail,
    PlanetHistoryResponse,
    PlanetPublication,
    PlanetPublicationsResponse,
    PlanetsListResponse,
    PlanetSummary,
    Publication,
    PublicationPlanetsResponse,
    Satellite,
    SceneHints,
    SceneResponse,
    StatsResponse,
    StorageInfo,
    SySnumAudit,
    SystemGeometryResponse,
    SystemGeometryRow,
    TopAuthor,
    TopAuthorsResponse,
)
from api.references import change_description, change_refs
from api.scene import derive_scene_hints
from api.starfield import render_webp_cached, settings_from_env

load_dotenv()

SLO_FRESHNESS_HOURS = 26

# Neon Build plan ceiling (upgraded from the 500 MB free tier, 2026-10).
NEON_STORAGE_LIMIT_BYTES = 5 * 1024 * 1024 * 1024  # 5 GB
STORAGE_WARNING_THRESHOLD = 0.80   # warn at 80% of limit
STORAGE_CRITICAL_THRESHOLD = 0.95  # critical at 95%

app = FastAPI(
    title="exoplanet_citation",
    description=(
        "Public read-only API over the exoplanet_citation data warehouse. "
        "Daily-refreshed catalog of confirmed exoplanets from the NASA Exoplanet "
        "Archive, with field-tier-classified change events. Phase 2 will add "
        "the citation graph and Gaia DR3 host-star enrichment."
    ),
    version="0.1.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)

# Vercel's CDN only caches a function response that carries s-maxage; plain
# max-age reaches the browser alone, so every other request runs the function
# and wakes Neon. Catalog data changes once a day (nightly ETL, ~06:00 UTC)
# and Vercel purges its CDN cache on every production deploy, so an hour at
# the edge plus a day of stale-while-revalidate is safe. Routes that set
# their own Cache-Control (health, starfield) keep it.
API_CACHE_CONTROL = "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400"


@app.middleware("http")
async def cdn_cache_headers(request: Request, call_next):
    response = await call_next(request)
    if (
        request.method == "GET"
        and response.status_code == 200
        and "cache-control" not in response.headers
    ):
        response.headers["Cache-Control"] = API_CACHE_CONTROL
    return response


def _connect() -> psycopg.Connection:
    return psycopg.connect(os.environ["DATABASE_URL"], connect_timeout=10)


def _to_change_record(row: dict) -> ChangeRecord:
    prev_ref, new_ref = change_refs(row)
    return ChangeRecord(
        change_id=row["change_id"],
        observed_at=row["observed_at"],
        pl_name=row["pl_name"],
        change_type=row["change_type"],
        field_name=row["field_name"],
        field_tier=row["field_tier"],
        prev_value=row["prev_value"],
        new_value=row["new_value"],
        diff_summary=row["diff_summary"],
        source_snapshot_date=row["source_snapshot_date"],
        prev_ref=prev_ref,
        new_ref=new_ref,
    )


# ---------- Feedback / issue reports (the one write path) ----------

FEEDBACK_TO = os.getenv("FEEDBACK_TO", "mark@pernotto.com")
FEEDBACK_FROM = os.getenv("FEEDBACK_FROM", "Exoplanet Atlas <onboarding@resend.dev>")
FEEDBACK_IP_SALT = os.getenv("FEEDBACK_IP_SALT", "exoplanet-citation")
FEEDBACK_MIN_FILL_MS = 2000          # faster than this == almost certainly a bot
FEEDBACK_RATE_LIMIT = 5              # accepted reports per client IP per window
FEEDBACK_RATE_WINDOW = timedelta(hours=1)


def _client_ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for", "")
    if fwd:
        return fwd.split(",")[0].strip()
    return request.client.host if request.client else ""


def _ip_hash(ip: str) -> str:
    # One-way: we keep only the hash, never the raw IP (see PRIVACY.md).
    return hashlib.sha256((FEEDBACK_IP_SALT + ip).encode()).hexdigest()


def _send_feedback_email(message: str, page_url: str | None, email: str | None) -> None:
    """Best-effort maintainer notification via Resend. Silent no-op if unconfigured.

    Uses stdlib urllib so the serverless function needs no dependency beyond
    api/requirements.txt (anything imported there must be listed in that file).
    """
    key = os.getenv("RESEND_API_KEY")
    if not key:
        return
    body = (
        "New issue report from the Exoplanet Atlas.\n\n"
        f"Page: {page_url or '(not provided)'}\n"
        f"Reply-to: {email or '(none given)'}\n\n"
        f"{message}\n"
    )
    payload: dict = {
        "from": FEEDBACK_FROM,
        "to": [FEEDBACK_TO],
        "subject": "[Exoplanet Atlas] New issue report",
        "text": body,
    }
    if email:
        payload["reply_to"] = email
    try:
        req = urllib.request.Request(
            "https://api.resend.com/emails",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
            method="POST",
        )
        urllib.request.urlopen(req, timeout=10).close()
    except Exception:
        pass  # the row is already stored; notification is a bonus, not a guarantee


@app.post("/api/feedback", response_model=FeedbackResponse, tags=["feedback"])
def submit_feedback(body: FeedbackRequest, request: Request) -> FeedbackResponse:
    """Accept a contact / issue report: store the row, email the maintainer.

    Anti-spam, cheapest first: a honeypot field that must stay empty, a minimum
    time-to-fill, and a per-client-IP hourly rate limit. Honeypot/timing failures
    return ok WITHOUT storing, so a bot gets no signal that it was caught.
    """
    if body.company:
        return FeedbackResponse(ok=True)
    if body.elapsed_ms is not None and body.elapsed_ms < FEEDBACK_MIN_FILL_MS:
        return FeedbackResponse(ok=True)

    message = body.message.strip()
    if not message:
        raise HTTPException(status_code=422, detail="Message is required.")
    email = (body.email or "").strip() or None
    ip_hash = _ip_hash(_client_ip(request))

    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT COUNT(*) AS c FROM feedback WHERE ip_hash = %s AND created_at >= %s",
                (ip_hash, datetime.now(UTC) - FEEDBACK_RATE_WINDOW),
            )
            if cur.fetchone()["c"] >= FEEDBACK_RATE_LIMIT:
                raise HTTPException(status_code=429, detail="Too many reports; please try again later.")
            cur.execute(
                "INSERT INTO feedback (page_url, message, contact_email, user_agent, ip_hash) "
                "VALUES (%s, %s, %s, %s, %s)",
                (body.page_url, message, email, request.headers.get("user-agent"), ip_hash),
            )

    _send_feedback_email(message, body.page_url, email)
    return FeedbackResponse(ok=True)


# ---------- Health ----------

@app.get("/api/health", response_model=HealthResponse, tags=["health"])
def health(response: Response) -> HealthResponse:
    """Pipeline health, freshness vs. SLO, and Neon storage utilization."""
    # Short edge cache: monitors still see near-live status, but a burst of
    # checks costs one Neon wake per minute instead of one per request.
    response.headers["Cache-Control"] = "public, max-age=0, s-maxage=60"
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT source_retrieved_at, snapshot_date FROM planets_snapshots "
                "ORDER BY snapshot_date DESC LIMIT 1"
            )
            snap = cur.fetchone()

            cutoff = datetime.now(UTC) - timedelta(days=30)
            cur.execute(
                "SELECT COUNT(*) AS c FROM discovery_changes "
                "WHERE observed_at >= %s "
                "AND (change_type IN ('NEW', 'REMOVED') OR field_tier = 'A')",
                (cutoff,),
            )
            recent_count = cur.fetchone()["c"]

            cur.execute("SELECT pg_database_size(current_database()) AS bytes")
            db_bytes = cur.fetchone()["bytes"]

    freshness: FreshnessInfo | None = None
    if snap:
        retrieved = snap["source_retrieved_at"]
        if retrieved.tzinfo is None:
            retrieved = retrieved.replace(tzinfo=UTC)
        age = round((datetime.now(UTC) - retrieved).total_seconds() / 3600, 2)
        freshness = FreshnessInfo(
            snapshot_date=snap["snapshot_date"],
            source_retrieved_at=retrieved,
            freshness_hours=age,
            slo_freshness_hours=SLO_FRESHNESS_HOURS,
            status="ok" if age <= SLO_FRESHNESS_HOURS else "stale",
            clock="A (time since last extract)",
            note="Clock A approximation. Phase-1.x work upgrades to Clock B (upstream last_modified).",
        )

    pct = db_bytes / NEON_STORAGE_LIMIT_BYTES
    if pct >= STORAGE_CRITICAL_THRESHOLD:
        storage_status = "critical"
    elif pct >= STORAGE_WARNING_THRESHOLD:
        storage_status = "warning"
    else:
        storage_status = "ok"
    storage = StorageInfo(
        bytes_used=db_bytes,
        bytes_limit=NEON_STORAGE_LIMIT_BYTES,
        pct_used=round(pct * 100, 2),
        status=storage_status,
    )

    overall = "no_data"
    if freshness:
        overall = freshness.status
        if storage_status != "ok":
            overall = storage_status

    return HealthResponse(
        status=overall,
        checked_at=datetime.now(UTC),
        freshness=freshness,
        recent_change_count=recent_count,
        storage=storage,
    )


# ---------- Stats ----------

@app.get("/api/stats", response_model=StatsResponse, tags=["stats"])
def stats() -> StatsResponse:
    """Top-level counts and aggregations: snapshot range, totals, breakdowns
    by year and discovery method (uses the most recent snapshot)."""
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT
                    (SELECT COUNT(*) FROM planets_current) AS total_planets,
                    (SELECT COUNT(DISTINCT snapshot_date) FROM planets_snapshots) AS total_snapshots,
                    (SELECT COUNT(*) FROM discovery_changes) AS total_change_events,
                    (SELECT MIN(snapshot_date) FROM planets_snapshots) AS earliest,
                    (SELECT MAX(snapshot_date) FROM planets_snapshots) AS latest,
                    -- Full scan of the latest snapshot (~1.3 s); this
                    -- endpoint is edge-cached and refreshed in the background.
                    (SELECT COUNT(*) FROM archive_values) AS archive_values_total,
                    -- Reviews that still match the archive. Filtering on
                    -- reviewed planets first keeps this to those rows.
                    (SELECT COUNT(*) FROM archive_value_reviews rv
                     JOIN archive_values a
                       ON a.pl_name = rv.pl_name AND a.archive_field = rv.archive_field
                      AND a.bibcode = rv.archive_bibcode AND a.value = rv.archive_value
                     WHERE a.pl_name = ANY(ARRAY(SELECT pl_name FROM archive_value_reviews))
                    ) AS archive_values_reviewed
                """
            )
            head = cur.fetchone()

            cur.execute(
                "SELECT disc_year, COUNT(*) AS c FROM planets_current "
                "WHERE disc_year IS NOT NULL GROUP BY disc_year ORDER BY disc_year"
            )
            by_year = {row["disc_year"]: row["c"] for row in cur.fetchall()}

            cur.execute(
                "SELECT discoverymethod, COUNT(*) AS c FROM planets_current "
                "WHERE discoverymethod IS NOT NULL GROUP BY discoverymethod "
                "ORDER BY c DESC"
            )
            by_method = {row["discoverymethod"]: row["c"] for row in cur.fetchall()}

    return StatsResponse(
        total_planets=head["total_planets"],
        total_snapshots=head["total_snapshots"],
        total_change_events=head["total_change_events"],
        earliest_snapshot=head["earliest"],
        latest_snapshot=head["latest"],
        archive_values_total=head["archive_values_total"],
        archive_values_reviewed=head["archive_values_reviewed"],
        discoveries_by_year=by_year,
        discoveries_by_method=by_method,
    )


# ---------- Discoveries (change events) ----------

@app.get("/api/discoveries/latest", response_model=DiscoveriesResponse, tags=["discoveries"])
def discoveries_latest(
    days: int = Query(30, ge=1, le=365, description="Days of history (1–365)"),
    limit: int = Query(500, ge=1, le=1000),
) -> DiscoveriesResponse:
    """Recent surfaced changes: NEW / REMOVED / Tier-A PARAMETER_CHANGE
    from the last `days` days, newest first."""
    cutoff = datetime.now(UTC) - timedelta(days=days)
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT change_id, observed_at, pl_name, change_type, field_name,
                       field_tier, prev_value, new_value, diff_summary, source_snapshot_date,
                       prev_reflink, new_reflink
                FROM discovery_changes
                WHERE observed_at >= %s
                  AND (change_type IN ('NEW', 'REMOVED') OR field_tier = 'A')
                ORDER BY observed_at DESC
                LIMIT %s
                """,
                (cutoff, limit),
            )
            rows = cur.fetchall()

            cur.execute("SELECT MAX(snapshot_date) AS d FROM planets_snapshots")
            latest_snapshot = cur.fetchone()["d"]

    return DiscoveriesResponse(
        generated_at=datetime.now(UTC),
        window_days=days,
        change_count=len(rows),
        changes=[_to_change_record(r) for r in rows],
        latest_snapshot=latest_snapshot,
    )


@app.get(
    "/api/discoveries/by-month/{yyyy_mm}",
    response_model=DiscoveriesResponse,
    tags=["discoveries"],
)
def discoveries_by_month(
    yyyy_mm: str = Path(pattern=r"^\d{4}-\d{2}$", description="Format: YYYY-MM"),
) -> DiscoveriesResponse:
    """All surfaced changes within a calendar month."""
    try:
        year, month = (int(p) for p in yyyy_mm.split("-"))
        if not (1 <= month <= 12):
            raise ValueError("month out of range")
        start = datetime(year, month, 1, tzinfo=UTC)
        end = datetime(year + (month == 12), (month % 12) + 1, 1, tzinfo=UTC)
    except (ValueError, TypeError) as e:
        raise HTTPException(status_code=400, detail=f"Invalid month {yyyy_mm}: {e}") from e

    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT change_id, observed_at, pl_name, change_type, field_name,
                       field_tier, prev_value, new_value, diff_summary, source_snapshot_date,
                       prev_reflink, new_reflink
                FROM discovery_changes
                WHERE observed_at >= %s AND observed_at < %s
                  AND (change_type IN ('NEW', 'REMOVED') OR field_tier = 'A')
                ORDER BY observed_at DESC
                """,
                (start, end),
            )
            rows = cur.fetchall()

    return DiscoveriesResponse(
        generated_at=datetime.now(UTC),
        window_days=(end - start).days,
        change_count=len(rows),
        changes=[_to_change_record(r) for r in rows],
    )


# ---------- Planets ----------

# The archive stores self-luminous planets' fitted effective temperatures in
# pl_eqt (finding F2, docs/data_quality_checks.md). For planets on the reviewed
# list in archive_field_reclassifications, pl_eqt is reported as NULL and the
# value is served as effective_temperature through planet_derived_measurements.
# Both column lists below select FROM planets_snapshots without an alias.
_PL_EQT_RECLASSIFIED = """EXISTS (
        SELECT 1 FROM archive_field_reclassifications r
        WHERE r.pl_name = planets_snapshots.pl_name AND r.archive_field = 'pl_eqt')"""
_PL_EQT_COLS = f"""
    CASE WHEN {_PL_EQT_RECLASSIFIED} THEN NULL ELSE pl_eqt END AS pl_eqt,
    {_PL_EQT_RECLASSIFIED} AS pl_eqt_reclassified"""

# Columns of planet_measurements_resolved (migration 132), aliased d: every
# derived measurement, curated or archive, with its review status. `shown`
# marks the one row per planet and quantity the site displays.
_DERIVED_COLS = """d.quantity, d.value, d.unc_hi, d.unc_lo, d.value_min, d.value_max,
                       d.unit, d.model, d.bibcode, d.curator_note, d.provenance,
                       d.status, d.shown, d.archive_field, d.verdict, d.primary_bibcode,
                       d.review_evidence, d.review_note, d.reviewed_on"""

_PLANET_SUMMARY_COLS = f"""
    pl_name, hostname, sy_pnum, sy_snum, discoverymethod, disc_year, disc_facility,
    pl_orbper, pl_orbsmax, pl_orbeccen, pl_rade, pl_bmasse, {_PL_EQT_COLS}, sy_dist,
    (raw_row->>'cb_flag')::int AS cb_flag,
    gaia_dr3_id,
    (SELECT citation_count FROM discovery_papers
     WHERE bibcode = replace(substring(disc_refname FROM 'abs/([^/]+)/abstract'), '%%26', '&')
     LIMIT 1) AS disc_paper_citations,
    EXISTS (SELECT 1 FROM system_orbital_geometry g WHERE g.hostname = planets_snapshots.hostname) AS has_measured_geometry
"""

_PLANET_DETAIL_COLS = f"""
    pl_name, hostname, sy_snum, sy_pnum,
    (raw_row->>'cb_flag')::int AS cb_flag,
    discoverymethod, disc_year, disc_facility, disc_telescope, disc_instrument, disc_refname,
    pl_orbper, pl_orbsmax, pl_orbeccen,
    NULLIF(raw_row->>'pl_orblper','')::double precision AS pl_orblper,
    pl_rade, pl_bmasse, pl_dens, {_PL_EQT_COLS}, pl_insol,
    st_teff, st_rad, st_mass, st_lum, st_spectype, st_dist,
    sy_dist, ra, dec, gaia_dr3_id,
    snapshot_date, source_url, source_retrieved_at
"""


@app.get("/api/planets", response_model=PlanetsListResponse, tags=["planets"])
def planets_list(
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    q: str | None = Query(None, description="Search planet name or host name (ILIKE)"),
    discovery_method: str | None = Query(None, description="Filter by discoverymethod"),
    year: int | None = Query(None, description="Filter by disc_year"),
    cb_flag: int | None = Query(None, description="Filter by circumbinary flag (1 = circumbinary)"),
    has_geometry: bool = Query(False, description="Only planets in systems with measured 3D geometry"),
    min_mass: float | None = Query(None, description="Minimum planet mass in Earth masses (pl_bmasse)"),
    min_eccen: float | None = Query(None, description="Minimum orbital eccentricity (pl_orbeccen)"),
    sy_pnum_min: int | None = Query(None, description="Minimum number of planets in the system (sy_pnum)"),
    sy_snum_min: int | None = Query(None, description="Minimum number of stars in the system (sy_snum)"),
    multi_paper: bool = Query(False, description="Only planets linked to more than one publication"),
) -> PlanetsListResponse:
    """Paginated list of planets from the latest snapshot."""
    where = ["snapshot_date = (SELECT MAX(snapshot_date) FROM planets_snapshots)"]
    params: list = []
    if q:
        # Use IN-with-UNION instead of OR-with-LIKE. The earlier OR form
        # tripped the planner's selectivity estimator on multiple LIKE
        # branches, forcing a sequential scan with per-row plpgsql
        # function calls (~18s on 6k rows). With UNION, each branch is
        # planned independently and uses its own GIN trgm index. The
        # outer IN turns the whole thing into a hash semi-join.
        #
        # Reads normalized_pl_name / normalized_hostname (STORED
        # generated columns added in migration 097) directly so the
        # planner can use the GIN trgm indexes on those columns and
        # skip the per-row recheck function call -- critical for
        # broad-prefix queries like "Kepler-" that match thousands of
        # rows.
        where.append("""pl_name IN (
            SELECT pl_name FROM planets_snapshots
            WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM planets_snapshots)
              AND normalized_pl_name LIKE '%%' || normalize_alias(%s) || '%%'

            UNION

            SELECT pl_name FROM planets_snapshots
            WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM planets_snapshots)
              AND normalized_hostname LIKE '%%' || normalize_alias(%s) || '%%'

            UNION

            SELECT p.pl_name FROM planets_snapshots p
            JOIN planet_aliases a
              ON a.alias_kind = 'planet' AND a.canonical_name = p.pl_name
            WHERE p.snapshot_date = (SELECT MAX(snapshot_date) FROM planets_snapshots)
              AND a.normalized_alias LIKE '%%' || normalize_alias(%s) || '%%'

            UNION

            SELECT p.pl_name FROM planets_snapshots p
            JOIN planet_aliases a
              ON a.alias_kind = 'host' AND a.canonical_name = p.hostname
            WHERE p.snapshot_date = (SELECT MAX(snapshot_date) FROM planets_snapshots)
              AND a.normalized_alias LIKE '%%' || normalize_alias(%s) || '%%'
        )""")
        params.extend([q, q, q, q])
    if discovery_method:
        where.append("discoverymethod = %s")
        params.append(discovery_method)
    if year is not None:
        where.append("disc_year = %s")
        params.append(year)
    if cb_flag is not None:
        where.append("(raw_row->>'cb_flag')::int = %s")
        params.append(cb_flag)
    if has_geometry:
        where.append("EXISTS (SELECT 1 FROM system_orbital_geometry g WHERE g.hostname = planets_snapshots.hostname)")
    if min_mass is not None:
        where.append("pl_bmasse >= %s")
        params.append(min_mass)
    if min_eccen is not None:
        where.append("pl_orbeccen >= %s")
        params.append(min_eccen)
    if sy_pnum_min is not None:
        where.append("sy_pnum >= %s")
        params.append(sy_pnum_min)
    if sy_snum_min is not None:
        where.append("sy_snum >= %s")
        params.append(sy_snum_min)
    if multi_paper:
        where.append(
            "(SELECT COUNT(*) FROM planet_publications pp "
            "WHERE pp.pl_name = planets_snapshots.pl_name) > 1"
        )
    where_clause = " AND ".join(where)

    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"SELECT COUNT(*) AS c FROM planets_snapshots WHERE {where_clause}",
                params,
            )
            total = cur.fetchone()["c"]

            cur.execute(
                f"""
                SELECT {_PLANET_SUMMARY_COLS}
                FROM planets_snapshots
                WHERE {where_clause}
                ORDER BY pl_name
                LIMIT %s OFFSET %s
                """,
                [*params, limit, offset],
            )
            rows = cur.fetchall()

    return PlanetsListResponse(
        total=total,
        limit=limit,
        offset=offset,
        results=[PlanetSummary(**r) for r in rows],
    )


# NOTE: this route must be registered BEFORE `/api/planets/{pl_name}` so FastAPI
# matches `/api/planets/recent` to the static path, not as a `pl_name="recent"` lookup.
@app.get("/api/planets/recent", response_model=PlanetsListResponse, tags=["planets"])
def planets_recent(limit: int = Query(100, ge=1, le=500), offset: int = Query(0, ge=0)) -> PlanetsListResponse:
    """Most recently confirmed planets, ordered by discovery year (newest first)."""
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT COUNT(*) AS c FROM planets_snapshots "
                "WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM planets_snapshots)"
            )
            total = cur.fetchone()["c"]

            cur.execute(
                f"""
                SELECT {_PLANET_SUMMARY_COLS}
                FROM planets_snapshots
                WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM planets_snapshots)
                ORDER BY disc_year DESC NULLS LAST, pl_name
                LIMIT %s OFFSET %s
                """,
                (limit, offset),
            )
            rows = cur.fetchall()

    return PlanetsListResponse(
        total=total,
        limit=limit,
        offset=offset,
        results=[PlanetSummary(**r) for r in rows],
    )


@app.get("/api/system-geometry", response_model=SystemGeometryResponse, tags=["planets"])
def system_geometry() -> SystemGeometryResponse:
    """All measured mutual inclinations (system_orbital_geometry), most misaligned first.

    Powers the "Measured 3D architecture" collection: the real angle between each
    planet's orbit and its system's reference plane, with method and source.
    """
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT hostname, pl_name, reference_pl_name, mutual_inclination_deg,
                       inclination_uncertainty_deg, method, bibcode, note
                FROM system_orbital_geometry
                ORDER BY mutual_inclination_deg DESC NULLS LAST, hostname, pl_name
                """
            )
            rows = cur.fetchall()
    return SystemGeometryResponse(rows=[SystemGeometryRow(**r) for r in rows])


@app.get("/api/inner-binaries", response_model=InnerBinariesResponse, tags=["planets"])
def inner_binaries() -> InnerBinariesResponse:
    """Inner-binary parameters (binary_companions where inner_binary), keyed by host.

    Powers the circumbinary collection: the two stars the planet orbits, with the
    source paper the masses came from.
    """
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT hostname, primary_mass_msun, component_mass_msun, separation_au,
                       orbital_period_d, eccentricity, source_bibcode
                FROM binary_companions
                WHERE inner_binary = true
                ORDER BY hostname
                """
            )
            rows = cur.fetchall()
    return InnerBinariesResponse(rows=[InnerBinaryRow(**r) for r in rows])


@app.get("/api/atmospheres", response_model=AtmospheresResponse, tags=["planets"])
def atmospheres() -> AtmospheresResponse:
    """Curated atmospheric molecule detections (planet_atmospheres).

    Powers the atmospheres collection: each molecule with its detecting instrument,
    statistical significance, and source paper.
    """
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT pl_name, molecule, detection, instrument, confidence_sigma, bibcode
                FROM planet_atmospheres
                ORDER BY pl_name, molecule
                """
            )
            rows = cur.fetchall()
    return AtmospheresResponse(rows=[AtmosphereRow(**r) for r in rows])


# Quantities scoped to the "Interiors & composition" category. Kept in sync
# with web/src/lib/composition.ts COMPOSITION_QUANTITIES — duplicated rather
# than shared because the lists are read at different layers, but small enough
# that drift is easy to spot in review. Dynamical quantities (obliquity,
# rotation, etc.) deliberately omitted: they appear in the scene InfoPanel.
COMPOSITION_QUANTITIES = (
    "core_mass_fraction", "fe_mg_molar", "metal_mass_fraction",
    "total_metal_mass", "metals_from_solids", "metals_from_gas",
    "envelope_mass_fraction", "water_mass_fraction",
    "C/H", "O/H", "S/H", "N/H",
    "metallicity", "C/O", "mean_molecular_weight",
)


@app.get("/api/derived-measurements", response_model=DerivedMeasurementsResponse, tags=["planets"])
def derived_measurements(
    pl_name: str | None = Query(None, description="Restrict to one planet"),
    category: str | None = Query(
        None,
        description=(
            "Restrict to a quantity category. Currently supported: 'composition' "
            "(interiors / abundances / bulk atmospheric makeup). Anything else is "
            "ignored and all quantities are returned."
        ),
    ),
) -> DerivedMeasurementsResponse:
    """Literature-derived scalar properties (planet_measurements_resolved).

    Interior composition, elemental abundances, and metal budgets, each with its
    asymmetric uncertainty, the modelling assumption, and the source paper. The
    hostname is joined in so consumers can group by system. Powers the composition
    collection and the per-planet Composition block, where `category=composition`
    keeps the bulk-promoted dynamical rows (migrations 086/087) off the wire.
    """
    where_clauses: list[str] = []
    params: list = []
    if pl_name is not None:
        where_clauses.append("d.pl_name = %s")
        params.append(pl_name)
    if category == "composition":
        where_clauses.append("d.quantity = ANY(%s)")
        params.append(list(COMPOSITION_QUANTITIES))
    where = ("WHERE " + " AND ".join(where_clauses)) if where_clauses else ""
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"""
                SELECT d.pl_name, p.hostname, {_DERIVED_COLS}
                FROM planet_measurements_resolved d
                LEFT JOIN planets_current p ON p.pl_name = d.pl_name
                {where}
                ORDER BY p.hostname NULLS LAST, d.pl_name, d.quantity
                """,
                params,
            )
            rows = cur.fetchall()
    return DerivedMeasurementsResponse(rows=[DerivedMeasurementRow(**r) for r in rows])


def _manual_distance(cur, hostname: str) -> tuple[float | None, str | None]:
    """Literature-sourced fallback distance for hosts with no Gaia/sy_dist value.

    Returns (distance_pc, source_bibcode) or (None, None). The cursor must use
    dict_row. See migration 012_host_distances_manual.sql.

    Guarded by a savepoint so that if the table does not exist yet (code deployed
    before the migration ran), the failed lookup does not poison the surrounding
    transaction — it degrades to (None, None).
    """
    try:
        cur.execute("SAVEPOINT md")
        cur.execute(
            "SELECT distance_pc, source_bibcode FROM host_distances_manual WHERE hostname = %s",
            (hostname,),
        )
        r = cur.fetchone()
        cur.execute("RELEASE SAVEPOINT md")
    except psycopg.errors.UndefinedTable:
        cur.execute("ROLLBACK TO SAVEPOINT md")
        return None, None
    if not r:
        return None, None
    return r["distance_pc"], r.get("source_bibcode")


@app.get("/api/planets/{pl_name}", response_model=PlanetDetail, tags=["planets"])
def planet_detail(pl_name: str) -> PlanetDetail:
    """Single planet from the latest snapshot, with all 28 typed columns."""
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"""
                SELECT {_PLANET_DETAIL_COLS}
                FROM planets_snapshots
                WHERE pl_name = %s
                ORDER BY snapshot_date DESC
                LIMIT 1
                """,
                (pl_name,),
            )
            row = cur.fetchone()
            if row is not None:
                row["distance_manual_pc"], row["distance_manual_source"] = (
                    _manual_distance(cur, row["hostname"])
                )

    if row is None:
        raise HTTPException(status_code=404, detail=f"No planet named {pl_name!r}")
    return PlanetDetail(**row)


@app.get("/api/systems/{hostname}/planets", response_model=PlanetsListResponse, tags=["planets"])
def system_planets(hostname: str) -> PlanetsListResponse:
    """All planets orbiting a given host star (exact-match on hostname)."""
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"""
                SELECT {_PLANET_SUMMARY_COLS}
                FROM planets_snapshots
                WHERE hostname = %s
                  AND snapshot_date = (SELECT MAX(snapshot_date) FROM planets_snapshots)
                ORDER BY pl_name
                """,
                (hostname,),
            )
            rows = cur.fetchall()
    return PlanetsListResponse(
        total=len(rows),
        limit=len(rows),
        offset=0,
        results=[PlanetSummary(**r) for r in rows],
    )


@app.get(
    "/api/planets/{pl_name}/history",
    response_model=PlanetHistoryResponse,
    tags=["planets"],
)
def planet_history(pl_name: str) -> PlanetHistoryResponse:
    """Every change event for this planet, newest first."""
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            # Validate the planet exists at all (in any snapshot)
            cur.execute(
                "SELECT 1 FROM planets_snapshots WHERE pl_name = %s LIMIT 1",
                (pl_name,),
            )
            if cur.fetchone() is None:
                raise HTTPException(status_code=404, detail=f"No planet named {pl_name!r}")

            cur.execute(
                """
                SELECT change_id, observed_at, pl_name, change_type, field_name,
                       field_tier, prev_value, new_value, diff_summary, source_snapshot_date,
                       prev_reflink, new_reflink
                FROM discovery_changes
                WHERE pl_name = %s
                ORDER BY observed_at DESC
                """,
                (pl_name,),
            )
            rows = cur.fetchall()

    return PlanetHistoryResponse(
        pl_name=pl_name,
        change_count=len(rows),
        changes=[_to_change_record(r) for r in rows],
    )


@app.get(
    "/api/planets/{pl_name}/companions",
    response_model=list[BinaryCompanion],
    tags=["planets"],
)
def planet_companions(pl_name: str) -> list[BinaryCompanion]:
    """Wide-binary / triple-star components recorded for this planet's host system.

    Filters out optical doubles — WDS entries where projected separation
    (arcsec × system distance in pc) exceeds 25,000 AU. Above that range,
    physical binding becomes statistically vanishing (typical wide binaries
    cap around 20,000 AU; the loosest known reach ~30,000), so wider catalog
    pairs are almost always chance line-of-sight coincidences from crowded
    Kepler-field stars. They render absurdly far from the scene anyway.

    The system distance is taken from Gaia DR3 (`distance_gspphot_pc`) when
    available, falling back to the Exoplanet Archive's `sy_dist`. Earlier
    versions of this endpoint used `sy_dist` only, which let optical doubles
    through whenever the catalog row was missing it.

    The Gaia lookup uses LEFT JOIN LATERAL so it returns at most one row per
    hostname. host_stars_gaia is PK'd on gaia_dr3_id (not hostname) and is
    currently 1:1 with hostname empirically, but the schema does not enforce
    that — LATERAL keeps the companion row count exact regardless.
    """
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            # Distinguish "unknown planet" (404) from "known planet, no
            # companions" ([]); the join below returns [] for both.
            cur.execute("SELECT 1 FROM planets_current WHERE pl_name = %s", (pl_name,))
            if cur.fetchone() is None:
                raise HTTPException(status_code=404, detail=f"No planet named {pl_name!r}")
            cur.execute(
                """
                SELECT bc.component_designation, bc.primary_designation,
                       bc.separation_arcsec, bc.separation_au, bc.position_angle_deg,
                       bc.component_mag_v, bc.component_spectype, bc.source_catalog,
                       bc.source_bibcode, bc.inner_binary
                FROM planets_current p
                LEFT JOIN LATERAL (
                    SELECT distance_gspphot_pc
                    FROM host_stars_gaia
                    WHERE hostname = p.hostname
                    ORDER BY retrieved_at DESC NULLS LAST, gaia_dr3_id
                    LIMIT 1
                ) h ON true
                JOIN binary_companions bc ON bc.hostname = p.hostname
                WHERE p.pl_name = %s
                  AND (
                    bc.separation_arcsec IS NULL
                    OR COALESCE(h.distance_gspphot_pc, p.sy_dist) IS NULL
                    OR bc.separation_arcsec * COALESCE(h.distance_gspphot_pc, p.sy_dist) <= 25000
                  )
                ORDER BY bc.separation_arcsec NULLS LAST
                """,
                (pl_name,),
            )
            rows = cur.fetchall()
    return [BinaryCompanion(**r) for r in rows]


@app.get(
    "/api/planets/{pl_name}/satellites",
    response_model=list[Satellite],
    tags=["planets"],
)
def planet_satellites(pl_name: str) -> list[Satellite]:
    """Satellites (candidate exomoons) recorded for this catalog planet.

    Rows come from planet_satellites, curated from primary literature with an
    ADS bibcode per row. A paper that presents competing orbital fits its data
    cannot separate contributes one row per fit, with `preferred` marking the
    authors' favoured model; the preferred rows sort first. 404 when the
    planet is not in the catalog; an empty list when it is but has no
    satellites on file (the overwhelmingly common case).
    """
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT 1 FROM planets_current WHERE pl_name = %s", (pl_name,))
            if cur.fetchone() is None:
                raise HTTPException(status_code=404, detail=f"No planet named {pl_name!r}")
            cur.execute(
                """
                SELECT pl_name, satellite_designation, model, preferred, status,
                       detection_method, instrument,
                       period_days, period_unc_hi, period_unc_lo,
                       rv_semi_amplitude_ms, rv_semi_amplitude_unc_hi, rv_semi_amplitude_unc_lo,
                       eccentricity, eccentricity_unc_hi, eccentricity_unc_lo,
                       longitude_periastron_rad, longitude_periastron_unc_hi, longitude_periastron_unc_lo,
                       semi_major_axis_au, semi_major_axis_unc_hi, semi_major_axis_unc_lo,
                       msini_mjup, msini_unc_hi, msini_unc_lo,
                       mass_mjup, mass_unc_hi, mass_unc_lo,
                       bibcode, curator_note
                FROM planet_satellites
                WHERE pl_name = %s
                ORDER BY preferred DESC, model, satellite_designation
                """,
                (pl_name,),
            )
            rows = cur.fetchall()
    return [Satellite(**r) for r in rows]


@app.get(
    "/api/planets/{pl_name}/atmosphere",
    response_model=PlanetAtmosphereResponse,
    tags=["planets"],
)
def planet_atmosphere(pl_name: str) -> PlanetAtmosphereResponse:
    """Per-planet atmospheric campaigns + curated molecule detections, both
    carrying ADS bibcodes for visible attribution in the planet card.

    Returns two parallel lists: `observations` (one row per instrument-campaign
    spectrum harvested from NASA archives) and `detections` (one row per curated
    molecule detection result). The lists can each be empty independently; both
    empty for the vast majority of planets that haven't been observed
    atmospherically yet.
    """
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT spec_type, instrument, facility,
                       min_wavelength_um, max_wavelength_um, bibcode
                FROM planet_atmospheric_observations
                WHERE pl_name = %s
                ORDER BY bibcode NULLS LAST, instrument NULLS LAST
                """,
                (pl_name,),
            )
            obs_rows = cur.fetchall()

            cur.execute(
                """
                SELECT molecule, detection, instrument, confidence_sigma, bibcode
                FROM planet_atmospheres
                WHERE pl_name = %s
                ORDER BY molecule
                """,
                (pl_name,),
            )
            det_rows = cur.fetchall()

    return PlanetAtmosphereResponse(
        observations=[AtmosphericObservation(**r) for r in obs_rows],
        detections=[AtmosphericMolecule(**r) for r in det_rows],
    )


@app.get(
    "/api/planets/{pl_name}/sy_snum_audit",
    response_model=SySnumAudit,
    tags=["planets"],
)
def planet_sy_snum_audit(pl_name: str) -> SySnumAudit:
    """NASA EA sy_snum disagreement note for this planet's host, if one is on file.

    Returns the cited rationale and bibcodes when the curated `sy_snum_audit`
    table contains a row for the host, so the planet card can surface a visible
    "we differ from NASA EA because..." footnote. Responds 404 when there is no
    audit row, which is the common case.

    The Atlas only overrides an authoritative source when it can cite the
    override; this endpoint is the visible-to-the-researcher receipt.
    """
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT a.hostname, a.nasa_ea_sy_snum, a.supported_sy_snum,
                       a.rationale, a.source_bibcodes
                FROM planets_current p
                JOIN sy_snum_audit a ON a.hostname = p.hostname
                WHERE p.pl_name = %s
                """,
                (pl_name,),
            )
            row = cur.fetchone()

    if row is None:
        raise HTTPException(
            status_code=404,
            detail=f"No sy_snum audit row for the host of planet {pl_name!r}",
        )
    return SySnumAudit(**row)


@app.get(
    "/api/planets/{pl_name}/host_star",
    response_model=HostStarGaia,
    tags=["planets"],
)
def planet_host_star(pl_name: str) -> HostStarGaia:
    """Gaia DR3 record for the host star of the given planet."""
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT h.gaia_dr3_id, h.hostname,
                       h.parallax_mas, h.parallax_error,
                       h.pmra_mas_yr, h.pmdec_mas_yr, h.radial_velocity_km_s,
                       h.phot_g_mean_mag, h.phot_bp_mean_mag, h.phot_rp_mean_mag, h.bp_rp,
                       h.teff_gspphot, h.logg_gspphot, h.mh_gspphot, h.distance_gspphot_pc,
                       h.retrieved_at
                FROM planets_current p
                JOIN host_stars_gaia h ON h.hostname = p.hostname
                WHERE p.pl_name = %s
                ORDER BY h.retrieved_at DESC NULLS LAST, h.gaia_dr3_id
                LIMIT 1
                """,
                (pl_name,),
            )
            row = cur.fetchone()

    if row is None:
        raise HTTPException(
            status_code=404,
            detail=f"No Gaia host-star record for planet {pl_name!r}",
        )
    return HostStarGaia(**row)


# ---------- Starfield (per-vantage sky texture) ----------

@app.get(
    "/api/starfield/{pl_name}.webp",
    response_class=Response,
    tags=["scene"],
    summary="Per-vantage equirectangular sky texture as seen from this planet's host system",
)
def planet_starfield(pl_name: str) -> Response:
    """Reproject the Gaia DR3 starfield from this host system's vantage and
    return the result as a 6144×3072 equirectangular WebP (~4.5 MB; a PNG
    was ~16 MB, over Vercel's 10 MB edge-cache limit, so it never cached).

    Used by the frontend skydome in `web/src/pages/ScenePage.tsx`: the image
    is mapped onto the inside of a sphere around the camera, sampled by view
    direction per eye in WebXR. Each star's apparent magnitude is recomputed
    from the host's distance, so nearby stars get visibly shifted while
    distant stars stay roughly fixed — Phase 2 of `docs/STARFIELD_PLAN.md`.

    The texture for a given host system is fully determined by its galactic
    position, which doesn't change, so it's held at Vercel's edge for a year
    (`s-maxage`) and in browsers for a day. Vercel purges the edge cache on
    every production deploy, so re-running `etl/build_gaia_xyz.py` or changing
    the rasterizer shows up on the next deploy; browsers catch up within a day.
    """
    pl_name = unquote(pl_name)
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT p.ra, p.dec, p.sy_dist, h.distance_gspphot_pc,
                       m.distance_pc AS distance_manual_pc
                FROM planets_current p
                LEFT JOIN host_stars_gaia h ON h.hostname = p.hostname
                LEFT JOIN host_distances_manual m ON m.hostname = p.hostname
                WHERE p.pl_name = %s
                LIMIT 1
                """,
                (pl_name,),
            )
            row = cur.fetchone()

    if row is None:
        raise HTTPException(404, detail=f"Planet {pl_name!r} not found")

    host_xyz = resolve_host_xyz(row)
    if host_xyz is None:
        raise HTTPException(
            422,
            detail=(
                f"Planet {pl_name!r} has insufficient astrometric data "
                "(no usable ra/dec/distance) for per-vantage reprojection."
            ),
        )

    # render_webp_cached is process-cached by (host_xyz_pc, dims, mag_cutoff).
    # Cold renders at 6K take several seconds; hot lookups are instant.
    # Width / mag cutoff / quality come from .env for local users (see
    # .env.example); unset means the public-site defaults.
    img_bytes = render_webp_cached(tuple(host_xyz), *settings_from_env())

    return Response(
        content=img_bytes,
        media_type="image/webp",
        # Cold renders cost seconds of function CPU each, so the edge cache
        # is what keeps this endpoint affordable. See the docstring.
        headers={"Cache-Control": "public, max-age=86400, s-maxage=31536000"},
    )


_BIBCODE_SQL = "replace(substring(disc_refname FROM 'abs/([^/]+)/abstract'), '%%26', '&')"


@app.get("/api/authors/search", response_model=TopAuthorsResponse, tags=["authors"])
def authors_search(
    q: str = Query(..., min_length=2, description="Partial author name (ILIKE)"),
    limit: int = Query(20, ge=1, le=100),
) -> TopAuthorsResponse:
    """Search author names by partial match, ranked by planet count."""
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"""
                SELECT author_name, COUNT(DISTINCT p.pl_name) AS planet_count
                FROM planets_current p
                JOIN discovery_papers dp
                    ON dp.bibcode = {_BIBCODE_SQL}
                CROSS JOIN jsonb_array_elements_text(dp.authors) AS author_name
                WHERE author_name ILIKE %s
                GROUP BY author_name
                ORDER BY planet_count DESC, author_name
                LIMIT %s
                """,
                (f"%{q}%", limit),
            )
            rows = cur.fetchall()
    return TopAuthorsResponse(
        authors=[TopAuthor(author=r["author_name"], planet_count=r["planet_count"]) for r in rows]
    )


@app.get("/api/authors/top", response_model=TopAuthorsResponse, tags=["authors"])
def authors_top(
    limit: int = Query(20, ge=1, le=100),
) -> TopAuthorsResponse:
    """Most prolific exoplanet discoverers ranked by confirmed-planet count."""
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"""
                SELECT author_name, COUNT(DISTINCT p.pl_name) AS planet_count
                FROM planets_current p
                JOIN discovery_papers dp
                    ON dp.bibcode = {_BIBCODE_SQL}
                CROSS JOIN jsonb_array_elements_text(dp.authors) AS author_name
                GROUP BY author_name
                ORDER BY planet_count DESC, author_name
                LIMIT %s
                """,
                (limit,),
            )
            rows = cur.fetchall()

    return TopAuthorsResponse(
        authors=[TopAuthor(author=r["author_name"], planet_count=r["planet_count"]) for r in rows]
    )


@app.get("/api/authors/{author_name}", response_model=AuthorResponse, tags=["authors"])
def author_detail(author_name: str) -> AuthorResponse:
    """All confirmed-exoplanet discoveries for a given author (exact ADS name match)."""
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"""
                SELECT
                    p.pl_name, p.hostname, p.disc_year, p.discoverymethod,
                    dp.bibcode, dp.title AS paper_title, dp.journal,
                    dp.citation_count, dp.pub_date, dp.doi, dp.arxiv_id
                FROM planets_current p
                JOIN discovery_papers dp
                    ON dp.bibcode = {_BIBCODE_SQL}
                WHERE dp.authors @> jsonb_build_array(%s::text)
                ORDER BY p.disc_year DESC NULLS LAST, p.pl_name
                """,
                (author_name,),
            )
            rows = cur.fetchall()

    if not rows:
        raise HTTPException(
            status_code=404,
            detail=f"No confirmed discoveries found for author {author_name!r}",
        )

    return AuthorResponse(
        author=author_name,
        planet_count=len(rows),
        planets=[AuthorPlanet(**r) for r in rows],
    )


def _extract_bibcode(refname: str | None) -> str | None:
    m = re.search(r"abs/([^/]+)/abstract", refname or "")
    return unquote(m.group(1)) if m else None


@app.get(
    "/api/planets/{pl_name}/paper",
    response_model=DiscoveryPaper,
    tags=["planets"],
)
def planet_paper(pl_name: str) -> DiscoveryPaper:
    """Discovery paper metadata from NASA ADS for the given planet."""
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT disc_refname FROM planets_current WHERE pl_name = %s LIMIT 1",
                (pl_name,),
            )
            row = cur.fetchone()

    if row is None:
        raise HTTPException(status_code=404, detail=f"No planet named {pl_name!r}")

    bibcode = _extract_bibcode(row["disc_refname"])
    if not bibcode:
        raise HTTPException(
            status_code=404,
            detail=f"No ADS bibcode found in disc_refname for {pl_name!r}",
        )

    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT bibcode, title, authors, abstract, citation_count,
                       pub_date, journal, doi, arxiv_id
                FROM discovery_papers
                WHERE bibcode = %s
                """,
                (bibcode,),
            )
            paper = cur.fetchone()

    if paper is None:
        raise HTTPException(
            status_code=404,
            detail=f"No cached paper for bibcode {bibcode!r}",
        )

    return DiscoveryPaper(
        bibcode=paper["bibcode"],
        title=paper["title"],
        authors=paper["authors"] or [],
        abstract=paper["abstract"],
        citation_count=paper["citation_count"],
        pub_date=paper["pub_date"],
        journal=paper["journal"],
        doi=paper["doi"],
        arxiv_id=paper["arxiv_id"],
    )


# ---------- Publications (citation graph) ----------

_PUB_COLS = """
    pub.pub_id, pub.bibcode, pub.doi, pub.arxiv_id, pub.title,
    pub.authors, pub.abstract, pub.journal, pub.pub_date,
    pub.citation_count, pub.resolved_via, pub.confidence
"""


def _pub_row(row: dict) -> dict:
    return {**row, "authors": row["authors"] or []}


@app.get(
    "/api/planets/{pl_name}/scene",
    response_model=SceneResponse,
    tags=["scene"],
)
def planet_scene(pl_name: str) -> SceneResponse:
    """Composed payload for the VR/3D scene viewer.

    One round-trip returns: planet detail, host star Gaia record, sibling
    planets in the system, resolved binary companions, atmospheric
    observation campaigns + curated molecule detections, and a
    `scene_hints` block with renderer-ready derived values (sun color,
    angular size, day length, body type, survival estimate).
    """
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"""
                SELECT {_PLANET_DETAIL_COLS}
                FROM planets_snapshots
                WHERE pl_name = %s
                ORDER BY snapshot_date DESC
                LIMIT 1
                """,
                (pl_name,),
            )
            planet_row = cur.fetchone()

    if planet_row is None:
        raise HTTPException(status_code=404, detail=f"No planet named {pl_name!r}")

    hostname = planet_row["hostname"]

    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            # Host star Gaia (may be missing)
            cur.execute(
                """
                SELECT h.gaia_dr3_id, h.hostname,
                       h.parallax_mas, h.parallax_error,
                       h.pmra_mas_yr, h.pmdec_mas_yr, h.radial_velocity_km_s,
                       h.phot_g_mean_mag, h.phot_bp_mean_mag, h.phot_rp_mean_mag, h.bp_rp,
                       h.teff_gspphot, h.logg_gspphot, h.mh_gspphot, h.distance_gspphot_pc,
                       h.retrieved_at
                FROM host_stars_gaia h
                WHERE h.hostname = %s
                ORDER BY h.retrieved_at DESC NULLS LAST, h.gaia_dr3_id
                LIMIT 1
                """,
                (hostname,),
            )
            host_row = cur.fetchone()

            # Sibling planets in the same system — full detail so the scene
            # renderer can classify body type (needs pl_dens), color stars,
            # and apply per-planet visual treatments without extra round-trips.
            cur.execute(
                f"""
                SELECT {_PLANET_DETAIL_COLS}
                FROM planets_snapshots
                WHERE hostname = %s
                  AND snapshot_date = (SELECT MAX(snapshot_date) FROM planets_snapshots)
                ORDER BY pl_orbsmax NULLS LAST, pl_name
                """,
                (hostname,),
            )
            sibling_rows = cur.fetchall()

            # Binary companions (Milestone 1 data). Apply the same optical-
            # double filter as /api/planets/{pl_name}/companions — drop rows
            # whose projected separation (arcsec × system distance) exceeds
            # 25,000 AU, well past the statistical limit for physically-bound
            # pairs. Prefer Gaia DR3 distance when available; otherwise fall
            # back to the Exoplanet Archive's sy_dist.
            gaia_dist = host_row.get("distance_gspphot_pc") if host_row else None
            manual_pc, manual_src = _manual_distance(cur, hostname)
            planet_row["distance_manual_pc"] = manual_pc
            planet_row["distance_manual_source"] = manual_src
            effective_dist = next(
                (d for d in (gaia_dist, planet_row.get("sy_dist"), manual_pc) if d is not None),
                None,
            )
            cur.execute(
                """
                SELECT component_designation, primary_designation,
                       separation_arcsec, separation_au, position_angle_deg,
                       component_mag_v, component_spectype, source_catalog,
                       source_bibcode, inner_binary
                FROM binary_companions
                WHERE hostname = %s
                  AND (
                    separation_arcsec IS NULL
                    -- Typed casts: when no distance is known the param is
                    -- None, and an untyped NULL makes Postgres raise
                    -- IndeterminateDatatype (hosts with no Gaia match and no
                    -- sy_dist, e.g. CD-35 2722 B).
                    OR %s::double precision IS NULL
                    OR separation_arcsec * %s::double precision <= 25000
                  )
                ORDER BY separation_arcsec NULLS LAST
                """,
                (hostname, effective_dist, effective_dist),
            )
            companion_rows = cur.fetchall()

            # Satellites (candidate exomoons) of this planet; preferred model first.
            cur.execute(
                """
                SELECT pl_name, satellite_designation, model, preferred, status,
                       detection_method, instrument,
                       period_days, period_unc_hi, period_unc_lo,
                       rv_semi_amplitude_ms, rv_semi_amplitude_unc_hi, rv_semi_amplitude_unc_lo,
                       eccentricity, eccentricity_unc_hi, eccentricity_unc_lo,
                       longitude_periastron_rad, longitude_periastron_unc_hi, longitude_periastron_unc_lo,
                       semi_major_axis_au, semi_major_axis_unc_hi, semi_major_axis_unc_lo,
                       msini_mjup, msini_unc_hi, msini_unc_lo,
                       mass_mjup, mass_unc_hi, mass_unc_lo,
                       bibcode, curator_note
                FROM planet_satellites
                WHERE pl_name = %s
                ORDER BY preferred DESC, model, satellite_designation
                """,
                (pl_name,),
            )
            satellite_rows = cur.fetchall()

            # Atmospheric observation campaigns (bulk metadata)
            cur.execute(
                """
                SELECT spec_type, instrument, facility,
                       min_wavelength_um, max_wavelength_um, bibcode
                FROM planet_atmospheric_observations
                WHERE pl_name = %s
                ORDER BY bibcode NULLS LAST
                """,
                (pl_name,),
            )
            atm_obs_rows = cur.fetchall()

            # Curated atmospheric molecule detections for every planet in the
            # system, focal AND siblings, same as derived_measurements below.
            # Each row carries pl_name; consumers filter per planet (the focal
            # tint and each sibling's tint read the same array).
            cur.execute(
                """
                SELECT pl_name, molecule, detection, instrument, confidence_sigma, bibcode
                FROM planet_atmospheres
                WHERE pl_name IN (
                    SELECT pl_name FROM planets_current WHERE hostname = %s
                )
                ORDER BY pl_name, molecule
                """,
                (hostname,),
            )
            atm_det_rows = cur.fetchall()

            # Measured orbital geometry — every planet in this system if known
            cur.execute(
                """
                SELECT pl_name, reference_pl_name, mutual_inclination_deg,
                       inclination_uncertainty_deg, method, bibcode, note
                FROM system_orbital_geometry
                WHERE hostname = %s
                ORDER BY mutual_inclination_deg NULLS FIRST
                """,
                (hostname,),
            )
            geometry_rows = cur.fetchall()

            # Literature-derived scalar properties (composition, abundances,
            # rotation, circumplanetary-disk parameters, etc.) for every
            # planet in the system — focal AND siblings. Previously this
            # was restricted to the focal planet alone, which hid curated
            # data on siblings (e.g. PDS 70 c's circumplanetary disk is
            # well-characterized but never rendered when viewing the b
            # scene). Sibling enrichment in SceneContents reads from the
            # same array by filtering on pl_name.
            cur.execute(
                f"""
                SELECT d.pl_name, NULL::text AS hostname, {_DERIVED_COLS}
                FROM planet_measurements_resolved d
                -- = ANY(ARRAY(...)), not IN (SELECT ...): a plain array
                -- filter on pl_name is pushed down into the view, so only
                -- this system's rows are read. IN (SELECT ...) is a join,
                -- which made the view resolve every planet first (~1.8 s).
                WHERE d.pl_name = ANY(ARRAY(
                    SELECT pl_name FROM planets_current WHERE hostname = %s
                ))
                ORDER BY d.pl_name, d.quantity
                """,
                (planet_row["hostname"],),
            )
            derived_rows = cur.fetchall()

    return SceneResponse(
        planet=PlanetDetail(**planet_row),
        host_star=HostStarGaia(**host_row) if host_row else None,
        siblings=[PlanetDetail(**r) for r in sibling_rows],
        binary_companions=[BinaryCompanion(**r) for r in companion_rows],
        satellites=[Satellite(**r) for r in satellite_rows],
        atmospheric_observations=[AtmosphericObservation(**r) for r in atm_obs_rows],
        atmospheric_detections=[AtmosphericMolecule(**r) for r in atm_det_rows],
        orbital_geometry=[OrbitalGeometryRecord(**r) for r in geometry_rows],
        derived_measurements=[DerivedMeasurementRow(**r) for r in derived_rows],
        scene_hints=SceneHints(**derive_scene_hints(planet_row)),
    )


@app.get(
    "/api/planets/{pl_name}/publications",
    response_model=PlanetPublicationsResponse,
    tags=["publications"],
)
def planet_publications(pl_name: str) -> PlanetPublicationsResponse:
    """All publications linked to a planet, with co-planet lists for each.

    The co_planets array on each publication makes multi-planet papers
    surfaceable in one round-trip.
    """
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT 1 FROM planets_current WHERE pl_name = %s LIMIT 1",
                (pl_name,),
            )
            if cur.fetchone() is None:
                raise HTTPException(status_code=404, detail=f"No planet named {pl_name!r}")

            cur.execute(
                f"""
                SELECT {_PUB_COLS}, pp.role, pp.contribution,
                       COALESCE(
                           (SELECT array_agg(pp2.pl_name ORDER BY pp2.pl_name)
                            FROM planet_publications pp2
                            WHERE pp2.pub_id = pub.pub_id AND pp2.pl_name <> %s),
                           ARRAY[]::TEXT[]
                       ) AS co_planets
                FROM planet_publications pp
                JOIN publications pub ON pub.pub_id = pp.pub_id
                WHERE pp.pl_name = %s
                ORDER BY pp.role, pub.pub_date DESC NULLS LAST
                """,
                (pl_name, pl_name),
            )
            rows = cur.fetchall()

    return PlanetPublicationsResponse(
        pl_name=pl_name,
        publications=[PlanetPublication(**_pub_row(r)) for r in rows],
    )


@app.get(
    "/api/publications/{bibcode:path}",
    response_model=PublicationPlanetsResponse,
    tags=["publications"],
)
def publication_detail(bibcode: str) -> PublicationPlanetsResponse:
    """A single publication record and every planet it is linked to."""
    bibcode = unquote(bibcode)
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"SELECT {_PUB_COLS} FROM publications pub WHERE pub.bibcode = %s",
                (bibcode,),
            )
            pub = cur.fetchone()
            if pub is None:
                raise HTTPException(
                    status_code=404, detail=f"No publication with bibcode {bibcode!r}"
                )

            cur.execute(
                "SELECT pl_name FROM planet_publications WHERE pub_id = %s ORDER BY pl_name",
                (pub["pub_id"],),
            )
            planet_names = [r["pl_name"] for r in cur.fetchall()]

    return PublicationPlanetsResponse(**_pub_row(pub), planets=planet_names)


@app.get(
    "/api/authors/{author_name}/publications",
    response_model=list[Publication],
    tags=["publications"],
)
def author_publications(author_name: str) -> list[Publication]:
    """Publications from the citation graph where the given author appears."""
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"""
                SELECT DISTINCT {_PUB_COLS}
                FROM publications pub
                WHERE pub.authors @> jsonb_build_array(%s::text)
                ORDER BY pub.pub_date DESC NULLS LAST
                """,
                (author_name,),
            )
            rows = cur.fetchall()

    return [Publication(**_pub_row(r)) for r in rows]


# ---------- RSS feeds ----------

_SITE_URL = os.environ.get("SITE_URL", "https://exoplanetcitation.space")
_SURFACED = "(dc.change_type IN ('NEW', 'REMOVED') OR dc.field_tier = 'A')"
_CHANGE_COLS = """
    dc.change_id, dc.observed_at, dc.pl_name, dc.change_type,
    dc.field_name, dc.field_tier, dc.diff_summary,
    dc.prev_reflink, dc.new_reflink
"""


def _rfc822(dt: datetime) -> str:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.strftime("%a, %d %b %Y %H:%M:%S +0000")


def _change_title(c: dict) -> str:
    if c["change_type"] == "NEW":
        return f"New exoplanet confirmed: {c['pl_name']}"
    if c["change_type"] == "REMOVED":
        return f"Exoplanet removed: {c['pl_name']}"
    return f"Parameter update — {c['pl_name']}: {c['field_name']}"


def _build_rss(title: str, description: str, self_url: str, changes: list[dict]) -> Response:
    rss = Element("rss", {"version": "2.0", "xmlns:atom": "http://www.w3.org/2005/Atom"})
    ch = SubElement(rss, "channel")
    SubElement(ch, "title").text = title
    SubElement(ch, "link").text = _SITE_URL
    SubElement(ch, "description").text = description
    SubElement(ch, "language").text = "en-us"
    SubElement(ch, "lastBuildDate").text = _rfc822(datetime.now(UTC))
    SubElement(ch, "ttl").text = "1440"
    SubElement(ch, "atom:link", {
        "href": self_url,
        "rel": "self",
        "type": "application/rss+xml",
    })
    for c in changes:
        item = SubElement(ch, "item")
        SubElement(item, "title").text = _change_title(c)
        SubElement(item, "guid", {"isPermaLink": "false"}).text = f"change-{c['change_id']}"
        SubElement(item, "pubDate").text = _rfc822(c["observed_at"])
        SubElement(item, "description").text = change_description(c, c.get("diff_summary") or _change_title(c))
    ET.indent(rss, space="  ")
    xml = '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(rss, encoding="unicode")
    return Response(content=xml, media_type="application/rss+xml; charset=utf-8")


@app.get("/api/rss", tags=["rss"])
def rss_all(days: int = Query(30, ge=1, le=365)) -> Response:
    """RSS feed of all surfaced changes (NEW, REMOVED, Tier-A parameter updates)."""
    cutoff = datetime.now(UTC) - timedelta(days=days)
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"SELECT {_CHANGE_COLS} FROM discovery_changes dc "
                f"WHERE dc.observed_at >= %s AND {_SURFACED} "
                f"ORDER BY dc.observed_at DESC LIMIT 500",
                (cutoff,),
            )
            rows = cur.fetchall()
    return _build_rss(
        title="Exoplanet Discoveries",
        description="New, removed, and revised exoplanet records from the NASA Exoplanet Archive, diffed nightly.",
        self_url=f"{_SITE_URL}/api/rss",
        changes=rows,
    )


@app.get("/api/rss/planet/{pl_name}", tags=["rss"])
def rss_planet(pl_name: str = Path(...)) -> Response:
    """RSS feed for a single planet — all surfaced changes to that planet."""
    pl_name = unquote(pl_name)
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"SELECT {_CHANGE_COLS} FROM discovery_changes dc "
                f"WHERE dc.pl_name = %s AND {_SURFACED} "
                f"ORDER BY dc.observed_at DESC LIMIT 200",
                (pl_name,),
            )
            rows = cur.fetchall()
    return _build_rss(
        title=f"{pl_name} — Exoplanet Updates",
        description=f"Parameter updates and status changes for {pl_name} from the NASA Exoplanet Archive.",
        self_url=f"{_SITE_URL}/api/rss/planet/{pl_name}",
        changes=rows,
    )


@app.get("/api/rss/system/{hostname}", tags=["rss"])
def rss_system(hostname: str = Path(...)) -> Response:
    """RSS feed for an entire planetary system — all surfaced changes to any planet orbiting this star."""
    hostname = unquote(hostname)
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"""
                SELECT {_CHANGE_COLS}
                FROM discovery_changes dc
                JOIN planets_current p ON p.pl_name = dc.pl_name
                WHERE p.hostname = %s AND {_SURFACED}
                ORDER BY dc.observed_at DESC LIMIT 200
                """,
                (hostname,),
            )
            rows = cur.fetchall()
    return _build_rss(
        title=f"{hostname} system — Exoplanet Updates",
        description=f"New and updated planets in the {hostname} system, from the NASA Exoplanet Archive.",
        self_url=f"{_SITE_URL}/api/rss/system/{hostname}",
        changes=rows,
    )


@app.get("/api/rss/author/{author_name}", tags=["rss"])
def rss_author(author_name: str = Path(...)) -> Response:
    """RSS feed for a discoverer — changes to planets they co-authored the discovery paper for."""
    author_name = unquote(author_name)
    with _connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"""
                SELECT {_CHANGE_COLS}
                FROM discovery_changes dc
                JOIN planets_current p ON p.pl_name = dc.pl_name
                JOIN discovery_papers dp
                    ON dp.bibcode = {_BIBCODE_SQL}
                WHERE dp.authors @> jsonb_build_array(%s::text)
                  AND {_SURFACED}
                ORDER BY dc.observed_at DESC LIMIT 200
                """,
                (author_name,),
            )
            rows = cur.fetchall()
    return _build_rss(
        title=f"{author_name} — Exoplanet Discoveries",
        description=f"Changes to exoplanets whose discovery paper lists {author_name} as a co-author.",
        self_url=f"{_SITE_URL}/api/rss/author/{author_name}",
        changes=rows,
    )


# ---------- Root ----------

@app.get("/", tags=["meta"])
def root() -> dict:
    """Service banner. Points at the OpenAPI docs."""
    return {
        "service": "exoplanet_citation",
        "version": "0.1.0",
        "docs": "/docs",
        "openapi": "/openapi.json",
        "endpoints": [
            "/api/health",
            "/api/stats",
            "/api/discoveries/latest",
            "/api/discoveries/by-month/{yyyy-mm}",
            "/api/planets",
            "/api/planets/{pl_name}",
            "/api/planets/{pl_name}/history",
            "/api/planets/{pl_name}/host_star",
            "/api/planets/{pl_name}/paper",
            "/api/planets/{pl_name}/publications",
            "/api/publications/{bibcode}",
            "/api/authors/{author_name}/publications",
            "/api/rss",
            "/api/rss/planet/{pl_name}",
            "/api/rss/system/{hostname}",
            "/api/rss/author/{author_name}",
        ],
    }
