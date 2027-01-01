// The one place the page opens the microphone, for a call and for dictation.
const sound = { audio: { echoCancellation: true, noiseSuppression: true } }

// Safari, and every browser on an iPhone, forgets that the microphone was allowed soon after the page lets go of it,
// and asks again at the next call or recording. There the microphone is kept between uses, silenced and feeding
// nothing, so a person is asked once. It is let go when the page is put away, so it is never held in the background.
let kept: MediaStream | undefined

const forgetsConsent = () => /apple/i.test(navigator.vendor ?? "")

const stop = (mic: MediaStream) => mic.getTracks().forEach(track => track.stop())

// An unplugged microphone has ended, and one the phone took for something else is muted. Neither can be used again.
const usable = (mic: MediaStream) => {
  const tracks = mic.getAudioTracks()
  return tracks.length > 0 && tracks.every(track => track.readyState === "live" && !track.muted)
}

const letGo = () => {
  if (!document.hidden || !kept) return
  stop(kept)
  kept = undefined
}

/** Opens the microphone. The browser asks the person unless the page is still holding it from last time. */
export async function openMicrophone(): Promise<MediaStream> {
  const mic = kept
  kept = undefined
  if (mic && usable(mic)) {
    for (const track of mic.getAudioTracks()) track.enabled = true
    return mic
  }
  if (mic) stop(mic)
  return navigator.mediaDevices.getUserMedia(sound)
}

/** Done with the microphone. Every call and recording hands back the stream it opened, exactly once. */
export function closeMicrophone(mic: MediaStream) {
  // A call started over a recording opens a second microphone, and the browser may end the first. The one kept is
  // one that still works.
  if (kept && !usable(kept)) stop(kept)
  else if (kept) return stop(mic)
  kept = undefined
  if (document.hidden || !forgetsConsent() || !usable(mic)) return stop(mic)
  for (const track of mic.getAudioTracks()) track.enabled = false
  kept = mic
  document.addEventListener("visibilitychange", letGo)
}
