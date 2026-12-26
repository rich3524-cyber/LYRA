import { ImageResponse } from 'next/og'

export const runtime = 'edge'
export const alt = 'LYRA — AI Social Media Intelligence'
export const size = { width: 1200, height: 630 }
export const contentType = 'image/png'

// Until 26 Dec 2026 this card rendered in Georgia and Arial -- the two fonts
// the design system explicitly forbids -- because ImageResponse ships no
// brand fonts and falls back to whatever the renderer has. The OG card is
// the first thing anyone sees of LYRA in a Slack unfurl or a search result,
// so it was the one surface showing the wrong typeface to the widest
// audience.
//
// These are .ttf rather than the .woff2 the app uses, which is not an
// oversight: ImageResponse renders through Satori, and Satori reads ttf, otf
// and woff but NOT woff2 -- it has no Brotli decompressor. Pointing it at
// the app's woff2 files fails at request time, not build time, so it would
// have shipped silently. Hence a second copy of the same three faces in a
// format Satori can actually parse. Same families, same weights as the page
// they advertise; same SIL OFL 1.1 licence, see the OFL.txt files alongside.
//
// Static instances, not the variable file: Satori does not apply variable
// axes, so a variable font would render every weight at its default and the
// 300 vs 400 distinction below would silently vanish.
// Each new URL() must be a static literal, never `./fonts/${name}`. A
// template literal is not statically analysable, so the bundler turns it
// into a directory-wide context module and resolves it to the wrong entry --
// here it handed Satori an OFL.txt, which failed at request time with
// "Unsupported OpenType signature Copy" (the first four bytes of
// "Copyright ..."). The build passed either way, so this only shows up by
// actually rendering the image.
const FONT_URLS = {
  dmSans300:          new URL('./fonts/dm-sans-300.ttf', import.meta.url),
  dmSans400:          new URL('./fonts/dm-sans-400.ttf', import.meta.url),
  instrumentSerif400: new URL('./fonts/instrument-serif-400.ttf', import.meta.url),
}

async function loadFont(url: URL): Promise<ArrayBuffer> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`OG font fetch failed: ${url.pathname} returned ${res.status}`)
  const buf = await res.arrayBuffer()
  // 0x00010000 (TrueType) or 'OTTO' (CFF). Checked because the failure mode
  // above was silent at build time and produced a 500 only when a crawler
  // asked for the card -- the least observable place for it to break.
  const sig = new DataView(buf).getUint32(0)
  if (sig !== 0x00010000 && sig !== 0x4f54544f) {
    throw new Error(`OG font ${url.pathname} is not ttf/otf (signature 0x${sig.toString(16)})`)
  }
  return buf
}

export default async function OgImage() {
  // Loaded in parallel -- this runs per request on the edge, and three
  // sequential awaits would put the round-trips on the critical path of a
  // crawler's fetch.
  const [dmSans300, dmSans400, instrumentSerif400] = await Promise.all([
    loadFont(FONT_URLS.dmSans300),
    loadFont(FONT_URLS.dmSans400),
    loadFont(FONT_URLS.instrumentSerif400),
  ])

  return new ImageResponse(
    (
      <div
        style={{
          background: '#080808',
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          position: 'relative',
          overflow: 'hidden',
        }}
      >
        {/* Ambient radial glow */}
        <div
          style={{
            position: 'absolute',
            width: 800,
            height: 500,
            borderRadius: '50%',
            background:
              'radial-gradient(ellipse at center, rgba(170,170,170,0.07) 0%, transparent 65%)',
            top: '50%',
            left: '50%',
            transform: 'translate(-50%, -50%)',
          }}
        />

        {/* Logo mark + wordmark */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            marginBottom: 36,
          }}
        >
          {/* Framed L */}
          <div
            style={{
              width: 60,
              height: 60,
              border: '2px solid #aaaaaa',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginRight: 20,
              flexShrink: 0,
            }}
          >
            <span
              style={{
                color: '#e2e2e2',
                fontSize: 38,
                fontFamily: 'Instrument Serif',
                fontWeight: 400,
                lineHeight: 1,
              }}
            >
              L
            </span>
          </div>
          {/* YRA */}
          <span
            style={{
              color: '#e2e2e2',
              fontSize: 46,
              letterSpacing: '0.3em',
              fontWeight: 300,
              fontFamily: 'DM Sans',
            }}
          >
            YRA
          </span>
        </div>

        {/* Separator line */}
        <div
          style={{
            // Satori collapses any 1px-high box to 2px wide, whatever the
            // declared width, so the rule is drawn as a border rather than
            // as a filled 48x1 div.
            width: 48,
            borderTop: '1px solid #333333',
            marginBottom: 32,
          }}
        />

        {/* Tagline */}
        <p
          style={{
            color: '#888888',
            fontSize: 24,
            fontFamily: 'DM Sans',
            fontWeight: 400,
            textAlign: 'center',
            maxWidth: 680,
            margin: 0,
            lineHeight: 1.4,
          }}
        >
          AI Social Media Intelligence
        </p>

        {/* Domain */}
        <p
          style={{
            position: 'absolute',
            bottom: 52,
            color: '#444444',
            fontSize: 15,
            fontFamily: 'DM Sans',
            fontWeight: 400,
            letterSpacing: '0.08em',
            margin: 0,
          }}
        >
          lyraonline.ai
        </p>
      </div>
    ),
    {
      ...size,
      fonts: [
        { name: 'DM Sans',          data: dmSans300,          weight: 300, style: 'normal' },
        { name: 'DM Sans',          data: dmSans400,          weight: 400, style: 'normal' },
        { name: 'Instrument Serif', data: instrumentSerif400, weight: 400, style: 'normal' },
      ],
    }
  )
}
