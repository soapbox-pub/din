/*
 * din-vad: tells speech from other sound on a phone call, as it comes
 * (electron/phone-agent.mts).
 *
 * The Assistant on a call used to take anything loud for someone talking:
 * a television, music, a room's chatter. This runs Silero VAD (MIT, 2 MB)
 * through sherpa-onnx's C library, the Speech optional feature's, opened here
 * as din-tts opens it so the system doesn't carry it. It's started with the
 * library's path and the model's, reads 16 kHz mono 16-bit samples from
 * stdin, and for every 512 of them (32 ms) writes one byte to stdout: '1'
 * while there's speech, '0' while there isn't. Once the model is loaded it
 * writes "DVAD", so the caller knows it's ready.
 */

#define _GNU_SOURCE

#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "sherpa-onnx/c-api/c-api.h"

typedef const SherpaOnnxVoiceActivityDetector *(*create_fn)(const SherpaOnnxVadModelConfig *, float);
typedef void (*accept_fn)(const SherpaOnnxVoiceActivityDetector *, const float *, int32_t);
typedef int32_t (*int_fn)(const SherpaOnnxVoiceActivityDetector *);
typedef void (*void_fn)(const SherpaOnnxVoiceActivityDetector *);

enum { WINDOW = 512 };

int main(int argc, char **argv) {
  if (argc != 3) {
    fprintf(stderr, "usage: din-vad <libsherpa-onnx-c-api.so> <silero_vad.onnx>\n");
    return 2;
  }
  void *lib = dlopen(argv[1], RTLD_NOW);
  if (!lib) {
    fprintf(stderr, "din-vad: %s\n", dlerror());
    return 1;
  }
  create_fn create = (create_fn)dlsym(lib, "SherpaOnnxCreateVoiceActivityDetector");
  accept_fn accept = (accept_fn)dlsym(lib, "SherpaOnnxVoiceActivityDetectorAcceptWaveform");
  int_fn detected = (int_fn)dlsym(lib, "SherpaOnnxVoiceActivityDetectorDetected");
  int_fn empty = (int_fn)dlsym(lib, "SherpaOnnxVoiceActivityDetectorEmpty");
  void_fn pop = (void_fn)dlsym(lib, "SherpaOnnxVoiceActivityDetectorPop");
  void_fn flush = (void_fn)dlsym(lib, "SherpaOnnxVoiceActivityDetectorFlush");
  if (!create || !accept || !detected || !empty || !pop || !flush) {
    fprintf(stderr, "din-vad: sherpa-onnx's library lacks the VAD API\n");
    return 1;
  }

  SherpaOnnxVadModelConfig config;
  memset(&config, 0, sizeof config);
  config.silero_vad.model = argv[2];
  config.silero_vad.threshold = 0.5f;
  // Short both ways: the caller times pauses and turns itself, and wants to
  // know about speech, not segments.
  config.silero_vad.min_silence_duration = 0.1f;
  config.silero_vad.min_speech_duration = 0.064f;
  // Past this a segment's threshold goes up; a call's never should.
  config.silero_vad.max_speech_duration = 3600.0f;
  config.silero_vad.window_size = WINDOW;
  config.sample_rate = 16000;
  config.num_threads = 1;
  config.provider = "cpu";

  const SherpaOnnxVoiceActivityDetector *vad = create(&config, 4.0f);
  if (!vad) {
    fprintf(stderr, "din-vad: couldn't load %s\n", argv[2]);
    return 1;
  }
  fwrite("DVAD", 1, 4, stdout);
  fflush(stdout);

  unsigned char bytes[WINDOW * 2];
  float samples[WINDOW];
  size_t have = 0;
  size_t got;
  unsigned long windows = 0;
  while ((got = fread(bytes + have, 1, sizeof bytes - have, stdin)) > 0) {
    have += got;
    if (have < sizeof bytes) continue;
    have = 0;
    for (int i = 0; i < WINDOW; i++) samples[i] = (int16_t)(bytes[i * 2] | bytes[i * 2 + 1] << 8) / 32768.0f;
    accept(vad, samples, WINDOW);
    // Its segments aren't wanted, and it keeps the samples of one until it
    // ends: an hour of chatter in the background would be 230 MB. Flushed
    // every 10 s, and dropped.
    if (++windows % 300 == 0) flush(vad);
    while (!empty(vad)) pop(vad);
    fputc(detected(vad) ? '1' : '0', stdout);
    fflush(stdout);
  }
  return 0;
}
