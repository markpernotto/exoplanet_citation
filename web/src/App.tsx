import { useEffect, useState } from 'react';
import { Link, Route, Routes, useLocation, useNavigationType, useSearchParams } from 'react-router-dom';
import SearchBar from './components/SearchBar';
import ThemeSwitcher from './components/ThemeSwitcher';
import { api, type StatsResponse } from './api';
import About from './pages/About';
import AuthorDetail from './pages/AuthorDetail';
import Collections from './pages/Collections';
import Feedback from './pages/Feedback';
import Feeds from './pages/Feeds';
import Home from './pages/Home';
import PlanetDetail from './pages/PlanetDetail';
import ScenePage from './pages/ScenePage';

// Scroll to top whenever the user navigates forward (clicking a link or
// search-submit). Browser-back ("POP") preserves the previous scroll position
// so going back from a planet detail returns you to where you were in the
// infinite-scroll list.
const VALID_THEMES = new Set(['phosphor-green', 'amber', 'cga', 'ega', 'hgc', 'plasma']);

function ThemeApplier() {
  const [searchParams] = useSearchParams();
  const theme = searchParams.get('theme') ?? '';
  useEffect(() => {
    const root = document.documentElement;
    if (VALID_THEMES.has(theme)) {
      root.dataset.theme = theme;
    } else {
      delete root.dataset.theme;
    }
    return () => { delete root.dataset.theme; };
  }, [theme]);
  return null;
}

function ScrollToTop() {
  const { pathname, search } = useLocation();
  const navType = useNavigationType();
  useEffect(() => {
    if (navType !== 'POP') {
      window.scrollTo(0, 0);
    }
  }, [pathname, search, navType]);
  return null;
}

function SiteTitle() {
  const [searchParams] = useSearchParams();
  const theme = searchParams.get('theme');
  const to = theme ? `/?theme=${theme}` : '/';
  return <h1><Link to={to}>Exoplanet Citation Atlas</Link></h1>;
}

function CatalogStats() {
  const [stats, setStats] = useState<StatsResponse | null>(null);
  useEffect(() => { api.stats().then(setStats).catch(() => {}); }, []);
  if (!stats) return null;
  return (
    <p style={{
      margin: '0.35rem 0 0',
      fontSize: '0.78rem',
      color: 'var(--fg-muted)',
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: '0.5rem',
    }}>
      <span>
        <strong style={{ color: 'var(--fg)' }}>{stats.total_planets.toLocaleString()}</strong> confirmed exoplanets
        {stats.latest_snapshot && <> · last refreshed {stats.latest_snapshot}</>}
      </span>
      <span aria-hidden>·</span>
      <a href="https://doi.org/10.5281/zenodo.20191479" target="_blank" rel="noopener noreferrer">
        DOI 10.5281/zenodo.20191479
      </a>
      <span aria-hidden>·</span>
      <Link to="/about">Methods &amp; data-quality notes →</Link>
    </p>
  );
}

export default function App() {
  return (
    <>
      <ScrollToTop />
      <ThemeApplier />
      <header className="site">
        <div className="site-inner">
          <div className="site-header-row">
            <SiteTitle />
            <span className="tagline">a public catalog of confirmed exoplanets and the papers that announced them</span>
            <ThemeSwitcher />
          </div>
          <SearchBar />
          <CatalogStats />
        </div>
      </header>

      <div className="layout">
        <main>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/planets/:plName" element={<PlanetDetail />} />
            <Route path="/planets/:plName/scene" element={<ScenePage />} />
            <Route path="/authors/:authorName" element={<AuthorDetail />} />
            <Route path="/feeds" element={<Feeds />} />
            <Route path="/about" element={<About />} />
            <Route path="/feedback" element={<Feedback />} />
            <Route path="/collections/:key" element={<Collections />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </main>

        <footer className="site">
          <div className="footer-line">
            Built as part of <a href="https://facetbuild.llc">Facet Build, LLC</a>
            {' · '}<Link to="/about">About</Link>
            {' · '}<a href="https://github.com/markpernotto/exoplanet_citation">Source on GitHub</a>
            {' · '}<a href="/docs">API docs</a>
            {' · '}<Link to="/feeds">Subscribe</Link>
            {' · '}<ReportIssueLink />
            {' · '}Data from <a href="https://exoplanetarchive.ipac.caltech.edu/">NASA Exoplanet Archive</a>
          </div>
          <div className="footer-line">
            Archive values are shown as the archive publishes them, cited to the paper it names,
            unless labelled as checked against that paper. <Link to="/about">How we check</Link>
          </div>
        </footer>
      </div>
    </>
  );
}

// Footer link to the issue form, carrying the page the reader is on (and theme)
// so the form pre-fills "Regarding: <page>". Self-reference is dropped when
// already on /feedback.
function ReportIssueLink() {
  const { pathname, search } = useLocation();
  const [params] = useSearchParams();
  const theme = params.get('theme');
  const qs = new URLSearchParams();
  if (!pathname.startsWith('/feedback')) qs.set('from', pathname + search);
  if (theme) qs.set('theme', theme);
  const q = qs.toString();
  return <Link to={`/feedback${q ? `?${q}` : ''}`}>Report an issue</Link>;
}

function NotFound() {
  return (
    <div className="empty">
      <p>That page doesn't exist.</p>
      <p><Link to="/">← back to home</Link></p>
    </div>
  );
}
