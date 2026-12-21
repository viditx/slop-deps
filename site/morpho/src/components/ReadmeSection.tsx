import { useState } from 'react';
import { BookOpen, Terminal } from 'lucide-react';
import { CatState, PixelSittingCat } from './PixelSittingCat';

const GITHUB_REPO_URL = 'https://github.com/viditx/slop-deps';
const VERSION = 'v0.0.8.1';

type Tab = 'overview' | 'threats' | 'security' | 'story';

export function ReadmeSection() {
  const [activeTab, setActiveTab] = useState<Tab>('overview');
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText('slopdeps');
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <section
      id="readme-section"
      data-testid="readme-section"
      className="relative w-full max-w-[720px] mx-auto px-4"
    >
      {/* Tab bar header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2 mb-[-2px] px-1">
        <div className="flex items-center gap-1.5 sm:gap-2">
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#080A0F] border-2 border-b-0 border-[#F5F5F0]/45 font-pixel text-[10px] uppercase tracking-[0.08em] text-[#F5F5F0]">
            <BookOpen aria-hidden="true" className="w-3.5 h-3.5" strokeWidth={2.5} />
            <span>readme.md</span>
          </span>
          <span className="font-terminal text-[11px] text-[#F5F5F0]/65">
            {VERSION}
          </span>
        </div>

        {/* Minimal segmented navigation */}
        <div className="flex flex-wrap items-center gap-1 bg-[#040507] p-1 border border-[#F5F5F0]/25 pixel-pill-clip">
          <button
            type="button"
            onClick={() => setActiveTab('overview')}
            className={`px-2 sm:px-2.5 py-1 font-pixel text-[8px] sm:text-[9px] uppercase tracking-[0.06em] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer focus-visible:outline-2 focus-visible:outline-[#F5F5F0] focus-visible:outline-offset-1 ${
              activeTab === 'overview'
                ? 'bg-[#F5F5F0] text-[#080A0F] font-bold'
                : 'text-[#F5F5F0]/60 hover:text-[#F5F5F0]'
            }`}
          >
            overview
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('threats')}
            className={`px-2 sm:px-2.5 py-1 font-pixel text-[8px] sm:text-[9px] uppercase tracking-[0.06em] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer focus-visible:outline-2 focus-visible:outline-[#F5F5F0] focus-visible:outline-offset-1 ${
              activeTab === 'threats'
                ? 'bg-[#F5F5F0] text-[#080A0F] font-bold'
                : 'text-[#F5F5F0]/60 hover:text-[#F5F5F0]'
            }`}
          >
            threat matrix
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('security')}
            className={`px-2 sm:px-2.5 py-1 font-pixel text-[8px] sm:text-[9px] uppercase tracking-[0.06em] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer focus-visible:outline-2 focus-visible:outline-[#F5F5F0] focus-visible:outline-offset-1 ${
              activeTab === 'security'
                ? 'bg-[#F5F5F0] text-[#080A0F] font-bold'
                : 'text-[#F5F5F0]/60 hover:text-[#F5F5F0]'
            }`}
          >
            security
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('story')}
            className={`px-2 sm:px-2.5 py-1 font-pixel text-[8px] sm:text-[9px] uppercase tracking-[0.06em] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer focus-visible:outline-2 focus-visible:outline-[#F5F5F0] focus-visible:outline-offset-1 ${
              activeTab === 'story'
                ? 'bg-[#F5F5F0] text-[#080A0F] font-bold'
                : 'text-[#F5F5F0]/60 hover:text-[#F5F5F0]'
            }`}
          >
            my note
          </button>
        </div>
      </div>

      {/* Main Card (double-layer notched pixel bezel matching DropBox) */}
      <div className="p-[2px] bg-[#F5F5F0]/50 pixel-card-clip shadow-[0_24px_64px_rgba(0,0,0,0.75)]">
        <div className="pixel-card-clip border border-[#F5F5F0]/25 bg-[#080A0F] p-5 sm:p-6 flex flex-col gap-5">
        
        {/* Top bar: title + cat */}
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="font-pixel text-lg sm:text-xl text-[#F5F5F0] tracking-[0.04em]">
                slop-deps
              </h2>
              <span className="pixel-pill-clip px-2 py-0.5 border border-[#F5F5F0]/25 bg-[#040507] font-pixel text-[8px] uppercase tracking-[0.06em] text-[#F5F5F0]/70">
                sentinel
              </span>
            </div>
            <p
              data-testid="readme-pitch"
              className="mt-1 font-terminal text-xs sm:text-[13px] text-[#F5F5F0]/80 leading-snug"
            >
              Catches fake packages invented by AI before they reach your lockfile.
            </p>
          </div>

          {/* Resident Cat (scaled down neatly) */}
          <div
            data-testid="readme-guard-cat"
            className="relative shrink-0 w-12 h-11 sm:w-16 sm:h-14"
            title="Resident Cat"
          >
            <div className="absolute top-0 right-0 origin-top-right scale-[0.38] sm:scale-[0.48]">
              <PixelSittingCat state={CatState.Purring} />
            </div>
          </div>
        </div>

        {/* TAB 1: OVERVIEW */}
        {activeTab === 'overview' && (
          <div className="flex flex-col gap-4 animate-context-item-in">
            {/* Quick Command Box */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 bg-[#040507] border border-[#F5F5F0]/20 p-2.5 sm:px-3.5">
              <div className="flex items-center gap-2 font-terminal text-xs sm:text-sm text-[#F5F5F0]">
                <Terminal className="w-3.5 h-3.5 text-[#F5F5F0]" />
                <span>$ slopdeps</span>
                <span className="text-[#F5F5F0]/65 text-[11px] hidden sm:inline">
                  or: slopdeps &lt;dir&gt;
                </span>
              </div>
              <button
                type="button"
                data-testid="readme-npx-chip"
                onClick={() => void handleCopy()}
                className="px-2.5 py-1 bg-[#F5F5F0]/15 hover:bg-[#F5F5F0]/30 font-pixel text-[9px] uppercase text-[#F5F5F0] pixel-pill-clip pixel-btn-anim cursor-pointer transition-colors"
              >
                {copied ? 'copied' : 'copy'}
              </button>
            </div>

            {/* 3-Tier Status Strip (Sleek Horizontal) */}
            <div
              data-testid="readme-tier-table"
              className="grid grid-cols-1 sm:grid-cols-3 gap-2"
            >
              <div className="border border-[#FB7185]/30 bg-[#FB7185]/5 p-2.5 flex flex-col gap-0.5">
                <div className="flex items-center justify-between">
                  <span className="font-terminal text-xs font-bold text-[#FB7185]">
                    HALLUCINATED
                  </span>
                  <span className="font-pixel text-[8px] uppercase px-1 border border-[#FB7185]/40 text-[#FB7185]">
                    critical
                  </span>
                </div>
                <p className="font-terminal text-[11px] text-[#F5F5F0]/65 leading-tight">
                  Package does not exist. Immediate hijack hazard.
                </p>
              </div>

              <div className="border border-[#FCD34D]/30 bg-[#FCD34D]/5 p-2.5 flex flex-col gap-0.5">
                <div className="flex items-center justify-between">
                  <span className="font-terminal text-xs font-bold text-[#FCD34D]">
                    SUSPICIOUS
                  </span>
                  <span className="font-pixel text-[8px] uppercase px-1 border border-[#FCD34D]/40 text-[#FCD34D]">
                    high
                  </span>
                </div>
                <p className="font-terminal text-[11px] text-[#F5F5F0]/65 leading-tight">
                  Typosquat / lookalike of a popular dependency.
                </p>
              </div>

              <div className="border border-[#F5F5F0]/30 bg-[#F5F5F0]/5 p-2.5 flex flex-col gap-0.5">
                <div className="flex items-center justify-between">
                  <span className="font-terminal text-xs font-bold text-[#F5F5F0]">
                    VERIFIED
                  </span>
                  <span className="font-pixel text-[8px] uppercase px-1 border border-[#F5F5F0]/40 text-[#F5F5F0]">
                    clean
                  </span>
                </div>
                <p className="font-terminal text-[11px] text-[#F5F5F0]/65 leading-tight">
                  Established package with verified release history.
                </p>
              </div>
            </div>

            {/* Micro spec tokens + Feedback link */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[#F5F5F0]/10">
              <div className="flex flex-wrap items-center gap-1.5 font-terminal text-[11px] text-[#F5F5F0]/60">
                <span className="text-[#F5F5F0]/85 font-medium">npm · PyPI · crates.io · Maven/Gradle</span>
                <span className="text-[#F5F5F0]/60">/</span>
                <span>zero dependencies</span>
                <span className="text-[#F5F5F0]/60">/</span>
                <span>Node &gt;= 18</span>
              </div>
              <a
                href="feedback.html"
                className="inline-flex items-center gap-1 font-pixel text-[9px] uppercase tracking-[0.06em] text-[#F5F5F0]/85 hover:text-white transition-colors"
              >
                <span>rate & feedback &rarr;</span>
              </a>
            </div>
          </div>
        )}

        {/* TAB 2: THREAT MATRIX */}
        {activeTab === 'threats' && (
          <div className="flex flex-col gap-3.5 animate-context-item-in">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="border border-[#FB7185]/30 bg-[#FB7185]/5 px-3 py-2.5">
                <span
                  data-testid="readme-stat-percent"
                  className="font-pixel text-base text-[#FB7185]"
                >
                  5–21%
                </span>
                <p className="mt-0.5 font-terminal text-[11px] text-[#F5F5F0]/70 leading-snug">
                  AI-suggested package names (Cursor, Copilot, Claude) that do not exist anywhere.
                </p>
              </div>
              <div className="border border-[#FCD34D]/30 bg-[#FCD34D]/5 px-3 py-2.5">
                <span
                  data-testid="readme-stat-repeat"
                  className="font-pixel text-base text-[#FCD34D]"
                >
                  43%
                </span>
                <p className="mt-0.5 font-terminal text-[11px] text-[#F5F5F0]/70 leading-snug">
                  Hallucinated names repeat across runs, creating prime slopsquatting targets.
                </p>
              </div>
            </div>

            <div className="border border-[#F5F5F0]/15 bg-[#040507] p-3 font-terminal text-xs text-[#F5F5F0]/75 leading-relaxed">
              <p>
                <strong className="text-[#F5F5F0]">Attack Surface:</strong> Attackers watch public LLM outputs, claim unregistered names on npm or PyPI, and wait for someone to run <code className="text-[#F5F5F0]">npm install</code> or <code className="text-[#F5F5F0]">pip install</code>.
              </p>
            </div>
          </div>
        )}

        {/* TAB 3: SECURITY */}
        {activeTab === 'security' && (
          <div
            data-testid="readme-security-block"
            className="flex flex-col gap-3 animate-context-item-in"
          >
            <div className="border border-[#F5F5F0]/30 bg-[#F5F5F0]/5 p-3 flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="font-pixel text-xs text-[#F5F5F0] uppercase tracking-[0.06em]">
                  Execution &amp; Gates
                </span>
                <span className="font-terminal text-xs text-[#F5F5F0] font-bold">
                  137/137 Tests Pass
                </span>
              </div>
              <p className="font-terminal text-[11px] text-[#F5F5F0]/75 leading-snug">
                Runs headless in your shell or browser with no listening sockets or telemetry. Exits 1 on hallucinated packages or leaked keys, 2 on scan or --strict errors.
              </p>
            </div>

            <div className="flex flex-wrap gap-1.5 font-pixel text-[8px] uppercase tracking-[0.05em] text-[#F5F5F0]/70">
              {['zero open ports', 'fail-closed exits', 'air-gapped mode', 'injection-guarded', 'zero telemetry'].map(
                (c) => (
                  <span key={c} className="px-2 py-0.5 border border-[#F5F5F0]/20 bg-[#040507]">
                    {c}
                  </span>
                )
              )}
            </div>
          </div>
        )}

        {/* TAB 4: MY NOTE (WRITTEN BY VIDIT) */}
        {activeTab === 'story' && (
          <div className="flex flex-col gap-3.5 animate-context-item-in">
            <div className="border border-[#F5F5F0]/30 bg-[#F5F5F0]/5 p-3.5 flex flex-col gap-2.5">
              <div className="flex items-center justify-between">
                <span className="font-pixel text-xs text-[#F5F5F0] uppercase tracking-[0.06em]">
                  My note (written by me)
                </span>
                <span className="font-terminal text-[11px] text-[#F5F5F0]/60">
                  Vidit (16yo)
                </span>
              </div>
              <p className="font-terminal text-xs text-[#F5F5F0]/85 leading-relaxed">
                hey there, this is vidit i like typing too much so the actual story behind this was one day i was working on my assignments then i saw my ai agent antigravity idle and i was like u lazy shit build something for me he said tell me what to build i got frustrated by him after all tho
              </p>
              <p className="font-terminal text-xs text-[#F5F5F0]/85 leading-relaxed">
                then i wen to zcode devday offer which i claimed i used it for the first time and then showed the code to antigravity antigravity showed brooo fake packages. then i ran antigravity said broo i need solution for this and then i named it slop deps( ai slop dependencies) then i made this in 2 weeks yes 2 weeks i went to claude he told me 4.5/10 and then i went to z.ai yes the one who is best in cybersecurity i guess he checked fixed it and done i know this is not an actual product to be sold i might launch a skill to stop the hallucinated packages so be ready give me ratings here
              </p>
            </div>

            <div className="flex items-center justify-between gap-3 pt-1">
              <a
                href="feedback.html"
                className="inline-flex items-center gap-2 px-3.5 py-2 bg-[#F5F5F0] hover:bg-white text-[#080A0F] font-pixel text-[10px] uppercase font-bold pixel-pill-clip transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97]"
              >
                <span>drop your ratings & feedback &rarr;</span>
              </a>
              <span className="font-terminal text-[11px] text-[#F5F5F0]/60">
                Takes 30 seconds
              </span>
            </div>
          </div>
        )}

        </div>
      </div>
    </section>
  );
}
