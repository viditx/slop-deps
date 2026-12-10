import { useEffect, useState } from 'react';

export enum CatState {
  Idle = 'idle',
  Scratching = 'scratching',
  Reporting = 'reporting',
  Alert = 'alert',
  Happy = 'happy',
  Purring = 'purring',
}

interface PixelSittingCatProps {
  state?: CatState;
  isDragging?: boolean;
  isHovered?: boolean;
  lookX?: number;
  lookY?: number;
  reducedMotion?: boolean;
  customBubbleText?: string | null;
  className?: string;
}

export function PixelSittingCat({
  state = CatState.Idle,
  isDragging = false,
  isHovered = false,
  lookX = 0,
  lookY = 0,
  reducedMotion = false,
  customBubbleText,
  className = '',
}: PixelSittingCatProps) {
  const [frame, setFrame] = useState(0);
  const [blinking, setBlinking] = useState(false);
  const [petted, setPetted] = useState(false);

  useEffect(() => {
    if (reducedMotion) {
      setFrame(0);
      setBlinking(false);
      return;
    }

    const tickMs =
      state === CatState.Scratching
        ? 65
        : state === CatState.Reporting
          ? 95
          : state === CatState.Purring
            ? 140
            : isDragging
              ? 110
              : 180;

    const interval = window.setInterval(() => {
      setFrame((f) => (f + 1) % 24);
    }, tickMs);

    const blinkLoop = window.setInterval(() => {
      setBlinking(true);
      window.setTimeout(() => setBlinking(false), 130);
    }, 4400);

    return () => {
      window.clearInterval(interval);
      window.clearInterval(blinkLoop);
    };
  }, [state, isDragging, reducedMotion]);

  const handlePet = () => {
    setPetted(true);
    window.setTimeout(() => setPetted(false), 1400);
  };

  const isScratching = state === CatState.Scratching && !reducedMotion;
  const isAlert = state === CatState.Alert;
  const isHappy = state === CatState.Happy || state === CatState.Purring || petted;
  const isPurring = state === CatState.Purring;

  const tailWave = reducedMotion
    ? 0
    : isAlert
      ? frame % 2 === 0
        ? -1
        : 1
      : Math.round(Math.sin((frame / 24) * Math.PI * 2));

  const breathY = reducedMotion
    ? 0
    : isScratching
      ? frame % 2 === 0
        ? 1
        : 0
      : isPurring
        ? frame % 4 < 2
          ? 1
          : 0
        : frame % 12 >= 6
          ? 1
          : 0;

  const hatBob = reducedMotion ? 0 : frame % 12 < 6 ? 0 : 1;
  const snowDriftA = reducedMotion ? 0 : frame % 16 < 8 ? 0 : 1;
  const snowDriftB = reducedMotion ? 0 : (frame + 8) % 16 < 8 ? 1 : 0;

  const earFlickL =
    !reducedMotion && frame === 19 && !isDragging && state === CatState.Idle
      ? 1
      : isAlert
        ? -1
        : 0;

  const leftPawScratchOffset = isScratching ? (frame % 2 === 0 ? -3 : 2) : 0;
  const rightPawScratchOffset = isScratching ? (frame % 2 === 0 ? 2 : -3) : 0;

  const pupilDx =
    isDragging || isScratching
      ? 0
      : Math.max(-1, Math.min(1, Math.round(lookX)));
  const pupilDy =
    isDragging || isScratching || state === CatState.Reporting
      ? 1
      : isHovered
        ? 1
        : Math.max(0, Math.min(1, Math.round(lookY)));

  const statusBubbleText =
    customBubbleText !== undefined
      ? customBubbleText
      : state === CatState.Scratching
        ? 'scratching...'
        : state === CatState.Reporting
          ? 'inspecting...'
          : state === CatState.Alert
            ? '! flagged'
            : state === CatState.Purring
              ? 'purr...'
              : state === CatState.Happy
                ? 'checked'
                : isDragging
                  ? 'drop file'
                  : petted
                    ? 'purr..'
                    : null;

  return (
    <div
      data-testid="pixel-sitting-cat"
      data-cat-state={state}
      onClick={handlePet}
      role="button"
      tabIndex={0}
      aria-label={`Festive 32-bit black and white cat (${state})`}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handlePet();
        }
      }}
      title="Click to pet"
      className={`group/cat relative z-30 inline-flex flex-col items-center cursor-pointer select-none ${className}`}
    >
      {/* Status / reaction bubble */}
      <div
        data-testid="cat-status-bubble"
        className={`mb-1.5 px-2 py-0.5 bg-[#080A0F] border font-pixel text-[9px] uppercase tracking-wider transition-all duration-150 pointer-events-none ${
          isAlert
            ? 'border-[#FB7185] text-[#FB7185]'
            : 'border-[#F5F5F0]/60 text-[#F5F5F0]'
        } ${
          statusBubbleText
            ? 'opacity-100 translate-y-0 scale-100'
            : 'opacity-0 translate-y-1 scale-90'
        }`}
      >
        {statusBubbleText || '...'}
      </div>

      <svg
        viewBox="0 -7 68 59"
        shapeRendering="crispEdges"
        className="w-[144px] h-[125px] md:w-[166px] md:h-[144px] overflow-visible transition-transform duration-200 group-hover/cat:-translate-y-0.5"
        aria-hidden="true"
      >
        {/* ================= AMBIENT TWINKLING PIXEL SNOWFLAKES ================= */}
        <g pointerEvents="none">
          <g transform={`translate(0, ${snowDriftA})`} opacity="0.78">
            <rect x="7" y="4" width="3" height="1" fill="#F5F5F0" />
            <rect x="8" y="3" width="1" height="3" fill="#F5F5F0" />
          </g>
          <g transform={`translate(0, ${snowDriftB})`} opacity="0.82">
            <rect x="57" y="7" width="3" height="1" fill="#F5F5F0" />
            <rect x="58" y="6" width="1" height="3" fill="#F5F5F0" />
          </g>
          <rect
            x="11"
            y={35 + snowDriftB}
            width="2"
            height="2"
            fill="#E2E8F0"
            opacity="0.55"
          />
          <rect
            x="60"
            y={29 + snowDriftA}
            width="1"
            height="1"
            fill="#FCD34D"
            opacity="0.75"
          />
        </g>

        {/* ================= CONTINUOUS FLUID S-CURVE FELINE TAIL (Right side) ================= */}
        <g transform={`translate(0, ${breathY})`}>
          <rect x="42" y="41" width="7" height="5" fill="#F5F5F0" />
          <rect x="47" y={38 + tailWave} width="6" height="6" fill="#F5F5F0" />
          <rect x="51" y={34 + tailWave} width="6" height="6" fill="#F5F5F0" />
          <rect
            x={54 - tailWave}
            y={29 + tailWave}
            width="5"
            height="7"
            fill="#F5F5F0"
          />
          <rect
            x={55 - tailWave}
            y={24 + tailWave}
            width="5"
            height="6"
            fill="#F5F5F0"
          />

          <rect x="42" y="42" width="6" height="3" fill="#0A0D14" />
          <rect x="47" y={39 + tailWave} width="5" height="4" fill="#0A0D14" />
          <rect x="51" y={35 + tailWave} width="4" height="4" fill="#0A0D14" />
          <rect
            x={55 - tailWave}
            y={30 + tailWave}
            width="3"
            height="5"
            fill="#0A0D14"
          />

          <rect x="44" y="42" width="3" height="1" fill="#1B2232" />
          <rect x="48" y={39 + tailWave} width="3" height="1" fill="#1B2232" />

          {/* Cream tail dip tip */}
          <rect
            x={56 - tailWave}
            y={25 + tailWave}
            width="3"
            height="3"
            fill="#F5F5F0"
          />
          <rect
            x={56 - tailWave}
            y={28 + tailWave}
            width="3"
            height="2"
            fill="#D6D6CE"
          />
        </g>

        {/* ================= SEATED BODY, HAUNCHES & CREAM CHEST ================= */}
        <path
          d="M21,27 h20 v2 h2 v4 h2 v6 h1 v9 h-30 v-9 h1 v-6 h2 v-4 h2 z"
          fill="#F5F5F0"
        />
        <path
          d="M22,28 h18 v2 h2 v4 h2 v6 h1 v7 h-28 v-7 h1 v-6 h2 v-4 h2 z"
          fill="#0A0D14"
        />

        {/* Subtle haunch contours */}
        <rect x="19" y="36" width="2" height="8" fill="#1B2232" />
        <rect x="41" y="36" width="2" height="8" fill="#1B2232" />
        <rect x="24" y="37" width="1" height="9" fill="#040507" />
        <rect x="37" y="37" width="1" height="9" fill="#040507" />
        <rect x="30" y="40" width="2" height="6" fill="#040507" />

        {/* Tuxedo cream chest bib */}
        <g transform={`translate(0, ${breathY})`}>
          <path
            d="M26,29 h10 v4 h-1 v3 h-1 v3 h-2 v2 h-2 v-2 h-2 v-3 h-1 v-3 h-1 z"
            fill="#F5F5F0"
          />
          <rect x="27" y="31" width="1" height="2" fill="#D6D6CE" />
          <rect x="34" y="31" width="1" height="2" fill="#D6D6CE" />
        </g>

        {/* ================= COZY CANDY-STRIPE CHRISTMAS SCARF & JINGLE BELL ================= */}
        <g transform={`translate(0, ${breathY})`}>
          {/* Hanging scarf tail on chest */}
          <rect x="21" y="28" width="6" height="8" fill="#040507" />
          <rect x="22" y="29" width="4" height="6" fill="#E11D48" />
          <rect x="22" y="31" width="4" height="1" fill="#F5F5F0" />
          <rect x="25" y="29" width="1" height="6" fill="#9F1239" />
          <rect x="22" y="35" width="1" height="2" fill="#F5F5F0" />
          <rect x="24" y="35" width="1" height="2" fill="#F5F5F0" />

          {/* Collar wrap */}
          <rect x="20" y="25" width="22" height="4" fill="#040507" />
          <rect x="21" y="25" width="20" height="3" fill="#E11D48" />
          <rect x="21" y="25" width="20" height="1" fill="#FB7185" />
          <rect x="24" y="25" width="2" height="3" fill="#F5F5F0" />
          <rect x="30" y="25" width="2" height="3" fill="#F5F5F0" />
          <rect x="36" y="25" width="2" height="3" fill="#F5F5F0" />
          <rect x="21" y="28" width="20" height="1" fill="#9F1239" />

          {/* Gold Jingle Bell centered at collar */}
          <rect x="29" y="28" width="4" height="4" fill="#040507" />
          <rect x="30" y="28" width="2" height="1" fill="#FEF08A" />
          <rect x="29" y="29" width="4" height="2" fill="#FCD34D" />
          <rect x="30" y="31" width="2" height="1" fill="#D97706" />
          <rect x="30" y="29" width="1" height="1" fill="#FFFBEB" />
          <rect x="31" y="30" width="1" height="1" fill="#92400E" />
        </g>

        {/* ================= SCULPTED FELINE HEAD, EARS, SANTA HAT & CHEEKS ================= */}
        <g transform={`translate(0, ${breathY})`}>
          {/* Left Pointed Feline Ear */}
          <g transform={`translate(0, ${earFlickL})`}>
            <path
              d="M17,5 h2 v1 h1 v1 h1 v2 h1 v4 h-6 v-6 h1 z"
              fill="#F5F5F0"
            />
            <path
              d="M18,6 h1 v1 h1 v1 h1 v4 h-4 v-5 h1 z"
              fill="#0A0D14"
            />
            <rect x="18" y="8" width="2" height="3" fill="#FB7185" />
            <rect x="18" y="9" width="1" height="2" fill="#FDA4AF" />
          </g>

          {/* Right Pointed Feline Ear */}
          <g transform={`translate(0, ${isAlert ? -1 : 0})`}>
            <path
              d="M43,5 h2 v2 h1 v6 h-6 v-4 h1 v-2 h1 v-1 h1 z"
              fill="#F5F5F0"
            />
            <path
              d="M43,6 h1 v1 h1 v5 h-4 v-4 h1 v-1 h1 z"
              fill="#0A0D14"
            />
            <rect x="42" y="8" width="2" height="3" fill="#FB7185" />
            <rect x="43" y="9" width="1" height="2" fill="#FDA4AF" />
          </g>

          {/* Rounded Cute Head Silhouette */}
          <path
            d="M22,11 h18 v1 h3 v2 h2 v2 h1 v5 h-1 v3 h-3 v1 h-3 v1 h-16 v-1 h-3 v-1 h-3 v-3 h-1 v-5 h1 v-2 h2 v-2 h3 z"
            fill="#F5F5F0"
          />
          <path
            d="M22,12 h18 v1 h3 v2 h1 v2 h1 v4 h-1 v2 h-2 v1 h-3 v1 h-16 v-1 h-3 v-1 h-2 v-2 h-1 v-4 h1 v-2 h1 v-2 h3 z"
            fill="#0A0D14"
          />

          {/* Subtle cheekbone fur contours */}
          <rect x="18" y="19" width="1" height="3" fill="#1B2232" />
          <rect x="43" y="19" width="1" height="3" fill="#1B2232" />

          {/* Tuxedo Cream Nose Bridge & Rounded :3 Muzzle Puffs */}
          <rect x="30" y="18" width="2" height="2" fill="#F5F5F0" />
          <path
            d="M26,20 h10 v1 h2 v3 h-3 v1 h-8 v-1 h-3 v-3 h2 z"
            fill="#F5F5F0"
          />
          <rect x="25" y="23" width="2" height="1" fill="#D6D6CE" />
          <rect x="35" y="23" width="2" height="1" fill="#D6D6CE" />

          {/* Cute Pink Pixel Nose & :3 Mouth */}
          <rect x="29" y="20" width="4" height="1" fill="#FB7185" />
          <rect x="30" y="21" width="2" height="1" fill="#E11D48" />
          <rect x="30" y="22" width="2" height="1" fill="#334155" />
          <rect x="28" y="23" width="2" height="1" fill="#475569" />
          <rect x="32" y="23" width="2" height="1" fill="#475569" />

          {/* Rosy Winter Cheeks */}
          <rect x="20" y="20" width="2" height="1" fill="#FB7185" opacity="0.82" />
          <rect x="40" y="20" width="2" height="1" fill="#FB7185" opacity="0.82" />

          {/* Crisp Short Whiskers */}
          <rect x="12" y="20" width="4" height="1" fill="#F5F5F0" />
          <rect x="13" y="22" width="3" height="1" fill="#D6D6CE" />
          <rect x="46" y="20" width="4" height="1" fill="#F5F5F0" />
          <rect x="46" y="22" width="3" height="1" fill="#D6D6CE" />

          {/* ================= EXPRESSIVE FELINE EYES ================= */}
          {isHappy ? (
            <g fill="#F5F5F0">
              <rect x="21" y="17" width="1" height="2" />
              <rect x="22" y="16" width="3" height="1" />
              <rect x="25" y="17" width="1" height="2" />

              <rect x="36" y="17" width="1" height="2" />
              <rect x="37" y="16" width="3" height="1" />
              <rect x="40" y="17" width="1" height="2" />
            </g>
          ) : blinking ? (
            <g fill="#D6D6CE">
              <rect x="21" y="17" width="5" height="1" />
              <rect x="36" y="17" width="5" height="1" />
            </g>
          ) : (
            <g>
              {/* Left Eye */}
              <rect
                x="21"
                y="15"
                width="5"
                height="4"
                fill={isAlert ? '#FB7185' : '#FEF3C7'}
              />
              <rect x="21" y="15" width="5" height="1" fill="#F5F5F0" />
              <rect
                x={23 + pupilDx}
                y={15 + pupilDy}
                width={isAlert ? '1' : '2'}
                height="3"
                fill="#040507"
              />
              <rect
                x={22 + pupilDx}
                y="15"
                width="1"
                height="1"
                fill="#FFFFFF"
              />

              {/* Right Eye */}
              <rect
                x="36"
                y="15"
                width="5"
                height="4"
                fill={isAlert ? '#FB7185' : '#FEF3C7'}
              />
              <rect x="36" y="15" width="5" height="1" fill="#F5F5F0" />
              <rect
                x={37 + pupilDx}
                y={15 + pupilDy}
                width={isAlert ? '1' : '2'}
                height="3"
                fill="#040507"
              />
              <rect
                x={36 + pupilDx}
                y="15"
                width="1"
                height="1"
                fill="#FFFFFF"
              />
            </g>
          )}

          {/* ================= PLUSH PIXEL SANTA HAT ================= */}
          {/* Dark backing outline so hat pops against cosmic background */}
          <path
            d="M21,9 h19 v-1 h-1 v-2 h1 v-1 h2 v-2 h3 v-1 h2 v2 h1 v1 h1 v2 h-4 v-1 h-4 v2 h-1 v1 z"
            fill="#040507"
          />
          <path
            d="M22,9 v-1 h1 v-2 h1 v-2 h2 v-2 h3 v-2 h4 v-1 h12 v2 h3 v3 h-3 v-2 h-4 v1 h-1 v3 h-1 v2 z"
            fill="#040507"
          />

          {/* Santa Red Plush Cone */}
          <path
            d="M23,9 v-1 h1 v-2 h1 v-2 h2 v-2 h3 v-1 h4 v-1 h11 v2 h2 v2 h-3 v-1 h-3 v1 h-1 v3 h-1 v2 z"
            fill="#E11D48"
          />
          {/* Left Sunlit Highlight on Cone */}
          <rect x="25" y="6" width="2" height="2" fill="#FB7185" />
          <rect x="27" y="4" width="2" height="2" fill="#FB7185" />
          <rect x="29" y="2" width="3" height="2" fill="#FB7185" />
          <rect x="33" y="1" width="6" height="1" fill="#FB7185" />

          {/* Lower-right Crease Shadow */}
          <rect x="36" y="6" width="3" height="3" fill="#9F1239" />
          <rect x="38" y="4" width="2" height="2" fill="#9F1239" />
          <rect x="42" y="3" width="3" height="1" fill="#9F1239" />

          {/* Bouncy Cream Pom-Pom at Drooping Tip */}
          <g transform={`translate(0, ${hatBob})`}>
            <rect x="44" y="3" width="6" height="6" fill="#040507" />
            <rect x="45" y="4" width="4" height="4" fill="#F5F5F0" />
            <rect x="46" y="3" width="2" height="1" fill="#F5F5F0" />
            <rect x="46" y="7" width="3" height="1" fill="#D6D6CE" />
          </g>

          {/* Fluffy Cream Fur Brim */}
          <rect x="21" y="9" width="20" height="4" fill="#040507" />
          <path
            d="M22,9 h18 v1 h1 v2 h-1 v1 h-18 v-1 h-1 v-2 h1 z"
            fill="#F5F5F0"
          />
          <rect x="22" y="12" width="18" height="1" fill="#D6D6CE" />
        </g>

        {/* ================= ARTICULATED CREAM FRONT PAWS (SCRATCHING OR GRIPPING) ================= */}
        {/* Left Paw */}
        <g transform={`translate(0, ${leftPawScratchOffset})`}>
          <path d="M22,44 h7 v4 h-1 v1 h-5 v-1 h-1 z" fill="#040507" />
          <path d="M23,44 h5 v3 h-5 z" fill="#F5F5F0" />
          <rect x="23" y="47" width="5" height="1" fill="#D6D6CE" />
          <rect x="24" y="45" width="1" height="3" fill="#64748B" />
          <rect x="26" y="45" width="1" height="3" fill="#64748B" />
          {isScratching && (
            <>
              <rect x="23" y="48" width="1" height="2" fill="#F5F5F0" />
              <rect x="25" y="48" width="1" height="3" fill="#F5F5F0" />
              <rect x="27" y="48" width="1" height="2" fill="#F5F5F0" />
            </>
          )}
        </g>

        {/* Right Paw */}
        <g transform={`translate(0, ${rightPawScratchOffset})`}>
          <path d="M33,44 h7 v4 h-1 v1 h-5 v-1 h-1 z" fill="#040507" />
          <path d="M34,44 h5 v3 h-5 z" fill="#F5F5F0" />
          <rect x="34" y="47" width="5" height="1" fill="#D6D6CE" />
          <rect x="35" y="45" width="1" height="3" fill="#64748B" />
          <rect x="37" y="45" width="1" height="3" fill="#64748B" />
          {isScratching && (
            <>
              <rect x="34" y="48" width="1" height="2" fill="#F5F5F0" />
              <rect x="36" y="48" width="1" height="3" fill="#F5F5F0" />
              <rect x="38" y="48" width="1" height="2" fill="#F5F5F0" />
            </>
          )}
        </g>
      </svg>
    </div>
  );
}
