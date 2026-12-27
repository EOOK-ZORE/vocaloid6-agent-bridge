import JSZip from "jszip";
import type { VprSequence } from "../../src/types/vpr.js";
import { createDefaultAiExp, createDefaultAiMidiEffects, TRACK_TYPE } from "../../src/vpr/constants.js";

export function createSanitizedBaselineSequence(): VprSequence {
  return {
    version: { major: 6, minor: 5, revision: 1 },
    vender: "Yamaha Corporation",
    title: "Baseline_V651_Sanitized",
    xUnknownTopField: { preserved: true, tag: "v651-fixture" },
    masterTrack: {
      samplingRate: 44100,
      mainTuning: 440.0,
      loop: { isEnabled: false, begin: 0, end: 0 },
      tempo: {
        isFolded: false,
        height: 0.0,
        global: { isEnabled: false, value: 12000 },
        ara: { isEnabled: true },
        events: [{ pos: 0, value: 12000 }],
      },
      timeSig: {
        isFolded: false,
        events: [{ bar: 0, numer: 4, denom: 4 }],
      },
      volume: {
        isFolded: false,
        height: 0.0,
        events: [{ pos: 0, value: 0 }],
      },
    },
    voices: [
      { compID: "BLPN54Z9CDYTPLCB", name: "AI_NurseRobot_TypeT" },
      { compID: "BLKEA452HDSKXLD7", name: "VOCALOID asa" },
    ],
    tracks: [
      {
        type: TRACK_TYPE.AI,
        name: "AI_Lead",
        color: 0,
        busNo: 0,
        isFolded: false,
        height: 0.0,
        volume: { isFolded: false, height: 0.0, events: [{ pos: 0, value: 0 }] },
        panpot: { isFolded: false, height: 0.0, events: [{ pos: 0, value: 0 }] },
        isMuted: false,
        isSoloMode: false,
        lastScrollPositionNoteNumber: 64,
        xUnknownTrackMeta: "keep-me",
        parts: [
          {
            pos: 0,
            duration: 15360,
            styleName: "No Effect",
            stylePresetID: "0c29827a-4289-495d-94d2-e23602d346c6",
            aiVoice: {
              compID: "BLPN54Z9CDYTPLCB",
              langIDs: [{ langID: 0 }, { langID: 1 }, { langID: 4 }],
            },
            midiEffects: createDefaultAiMidiEffects(),
            controllers: [
              {
                name: "s5Air",
                events: [
                  { pos: 0, value: 10 },
                  { pos: 1920, value: 25 },
                  { pos: 7680, value: 40 },
                ],
              },
            ],
            notes: [
              {
                lyric: "さ",
                phoneme: "s a",
                langID: 0,
                isProtected: false,
                isAiVibratoEnabled: true,
                pos: 1920,
                duration: 480,
                number: 64,
                velocity: 64,
                exp: { accent: 50, decay: 50, bendDepth: 0, bendLength: 0, opening: 127 },
                aiExp: createDefaultAiExp(),
                singingSkill: { duration: 160, weight: { pre: 64, post: 64 } },
                vibrato: { type: 0, duration: 0 },
                xUnknownNoteTag: 12345,
              },
              {
                lyric: "く",
                phoneme: "k M",
                langID: 0,
                isProtected: false,
                isAiVibratoEnabled: true,
                pos: 2400,
                duration: 480,
                number: 66,
                velocity: 68,
                exp: { accent: 50, decay: 50, bendDepth: 0, bendLength: 0, opening: 127 },
                aiExp: createDefaultAiExp(),
                singingSkill: { duration: 160, weight: { pre: 64, post: 64 } },
                vibrato: { type: 0, duration: 0 },
              },
              {
                lyric: "ら",
                phoneme: "4 a",
                langID: 0,
                isProtected: false,
                isAiVibratoEnabled: true,
                pos: 2880,
                duration: 960,
                number: 67,
                velocity: 70,
                exp: { accent: 50, decay: 50, bendDepth: 0, bendLength: 0, opening: 127 },
                aiExp: createDefaultAiExp(),
                singingSkill: { duration: 160, weight: { pre: 64, post: 64 } },
                vibrato: { type: 0, duration: 0 },
              },
            ],
          },
        ],
      },
      {
        type: TRACK_TYPE.CLASSIC,
        name: "Classic_Harmony",
        color: 1,
        busNo: 0,
        isFolded: false,
        height: 0.0,
        volume: { isFolded: false, height: 0.0, events: [{ pos: 0, value: 0 }] },
        panpot: { isFolded: false, height: 0.0, events: [{ pos: 0, value: 0 }] },
        isMuted: false,
        isSoloMode: false,
        parts: [
          {
            name: "HarmonyPart",
            pos: 0,
            duration: 15360,
            styleName: "No Effect",
            voice: { compID: "BLKEA452HDSKXLD7", langID: 0 },
            notes: [
              {
                lyric: "あ",
                phoneme: "a",
                isProtected: false,
                pos: 1920,
                duration: 960,
                number: 60,
                velocity: 64,
              },
            ],
          },
        ],
      },
      {
        type: TRACK_TYPE.AUDIO,
        name: "Instrumental_Audio",
        color: 2,
        busNo: 0,
        isFolded: false,
        height: 0.0,
        volume: { isFolded: false, height: 0.0, events: [{ pos: 0, value: 0 }] },
        panpot: { isFolded: false, height: 0.0, events: [{ pos: 0, value: 0 }] },
        isMuted: false,
        isSoloMode: false,
        parts: [
          {
            name: "Backing",
            pos: 0,
            duration: 15360,
            wav: { name: "backing.bin", originalName: "backing.wav" },
            region: { begin: 0, end: 15360 },
          },
        ],
      },
    ],
  };
}

export const FIXTURE_AUDIO_BYTES = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0xde, 0xad, 0xbe, 0xef]);

export async function buildBaselineVprBuffer(): Promise<Buffer> {
  const zip = new JSZip();
  zip.folder("Project/Audio");
  zip.file("Project/Audio/backing.bin", FIXTURE_AUDIO_BYTES);
  zip.file("Project/sequence.json", JSON.stringify(createSanitizedBaselineSequence(), null, 2));
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
