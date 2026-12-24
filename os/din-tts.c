/*
 * din-tts: Din's voice, kept loaded (electron/speech.mts).
 *
 * sherpa-onnx's command-line TTS loads Kokoro's 300 MB model for every
 * sentence, most of a second each time. This keeps it loaded and answers
 * sentence after sentence: it's started with the path of sherpa-onnx's C
 * library (the Speech optional feature's, opened here so the system doesn't
 * carry it), the model's folder and how many threads to use, then reads
 * requests from stdin, one per line:
 *
 *   <speaker id> <speed> <text>\n
 *
 * and answers each on stdout with a little-endian int32 sample count (-1 if
 * it failed), an int32 sample rate, and that many int16 samples. Once the
 * model is loaded it writes "DTTS" and the sample rate, so the caller knows
 * it's ready.
 *
 * Given a recording too (a 16-bit mono WAV file), the model is Pocket TTS,
 * which speaks in the voice of whoever is recorded; the speaker id and speed
 * are read and ignored. Its folder has the Speech feature's clone-* parts:
 * Pocket TTS's April 2026 English model, as KevinAHM/pocket-tts-onnx exports
 * it, rather than sherpa-onnx's own package (January's), whose encoder hears
 * a recording's first second alone, and which often drops a short
 * sentence's first word.
 */

#define _GNU_SOURCE

#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#include "sherpa-onnx/c-api/c-api.h"

typedef const SherpaOnnxOfflineTts *(*create_fn)(const SherpaOnnxOfflineTtsConfig *);
typedef const SherpaOnnxGeneratedAudio *(*generate_fn)(const SherpaOnnxOfflineTts *, const char *, const SherpaOnnxGenerationConfig *, SherpaOnnxGeneratedAudioProgressCallbackWithArg, void *);
typedef const SherpaOnnxWave *(*read_wave_fn)(const char *);
typedef void (*destroy_audio_fn)(const SherpaOnnxGeneratedAudio *);
typedef int32_t (*rate_fn)(const SherpaOnnxOfflineTts *);

static void put32(int32_t v) {
  unsigned char b[4] = {v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff};
  fwrite(b, 1, 4, stdout);
}

static char *join(const char *dir, const char *name) {
  size_t n = strlen(dir) + strlen(name) + 2;
  char *path = malloc(n);
  snprintf(path, n, "%s/%s", dir, name);
  return path;
}

static unsigned char *read_file(const char *path, size_t *size, size_t room) {
  FILE *f = fopen(path, "rb");
  if (!f) return NULL;
  fseek(f, 0, SEEK_END);
  long n = ftell(f);
  rewind(f);
  unsigned char *data = n > 0 ? malloc((size_t)n + room) : NULL;
  if (data && fread(data, 1, (size_t)n, f) != (size_t)n) {
    free(data);
    data = NULL;
  }
  fclose(f);
  *size = data ? (size_t)n : 0;
  return data;
}

/** A protobuf field of bytes: its tag, its length and what's in it. */
static size_t put_field(unsigned char *out, int field, const void *data, size_t n) {
  size_t at = 0;
  out[at++] = (unsigned char)(field << 3 | 2);
  size_t left = n;
  do {
    out[at++] = (unsigned char)((left & 0x7f) | (left > 0x7f ? 0x80 : 0));
    left >>= 7;
  } while (left);
  memcpy(out + at, data, n);
  return at + n;
}

static size_t put_int(unsigned char *out, int field, int v) {
  size_t at = 0;
  out[at++] = (unsigned char)(field << 3);
  for (; v > 0x7f; v >>= 7) out[at++] = (unsigned char)((v & 0x7f) | 0x80);
  out[at++] = (unsigned char)v;
  return at;
}

/**
 * April's model wants a vector it learned (bos_before_voice, a NumPy file)
 * ahead of the recording's own, which sherpa-onnx doesn't put there. So the
 * encoder does, in a copy in memory: the tensor it answers with, "latents",
 * is renamed where a node makes it (to a name as long, so nothing moves),
 * and a graph is written on the end that joins the vector and that tensor as
 * "latents". Protobuf reads a message given twice as the two merged.
 * Answers the copy's path, or NULL.
 */
static char *encoder_with_bos(const char *encoder, const char *bos) {
  enum { VECTOR = 1024 * 4, ROOM = VECTOR + 512 };
  size_t size, bos_size;
  unsigned char *vector = read_file(bos, &bos_size, 0);
  unsigned char *model = read_file(encoder, &size, ROOM);
  char *path = NULL;
  // As a node's output: field 2, seven bytes long. The graph's own output is
  // named in field 1.
  static const unsigned char made[] = "\x12\x07latents";
  int renamed = 0;
  if (!vector || !model || bos_size < VECTOR) goto done;
  for (unsigned char *at = model; (at = memmem(at, size - (size_t)(at - model), made, sizeof made - 1)); at += sizeof made - 1) {
    memcpy(at + 2, "latent_", 7);
    renamed++;
  }
  if (renamed != 1) goto done;

  static unsigned char tensor[ROOM], node[128], attribute[32], graph[ROOM];
  size_t n = 0, a = 0, g = 0;
  n += put_int(tensor + n, 1, 1);  // dims: 1, 1, 1024
  n += put_int(tensor + n, 1, 1);
  n += put_int(tensor + n, 1, 1024);
  n += put_int(tensor + n, 2, 1);  // float
  n += put_field(tensor + n, 8, "din_bos", 7);
  n += put_field(tensor + n, 9, vector + bos_size - VECTOR, VECTOR);
  size_t t = n;
  a += put_field(attribute + a, 1, "axis", 4);
  a += put_int(attribute + a, 3, 1);
  attribute[a++] = 20 << 3 & 0x7f | 0x80;  // type (field 20): int
  attribute[a++] = 20 >> 4;
  attribute[a++] = 2;
  n = 0;
  n += put_field(node + n, 1, "din_bos", 7);
  n += put_field(node + n, 1, "latent_", 7);
  n += put_field(node + n, 2, "latents", 7);
  n += put_field(node + n, 3, "din_bos_before_voice", 20);
  n += put_field(node + n, 4, "Concat", 6);
  n += put_field(node + n, 5, attribute, a);
  g += put_field(graph + g, 1, node, n);
  g += put_field(graph + g, 5, tensor, t);
  size += put_field(model + size, 7, graph, g);

  int fd = memfd_create("din-tts-encoder", 0);
  if (fd < 0) goto done;
  for (size_t at = 0; at < size;) {
    ssize_t wrote = write(fd, model + at, size - at);
    if (wrote <= 0) goto done;
    at += (size_t)wrote;
  }
  path = malloc(32);
  snprintf(path, 32, "/proc/self/fd/%d", fd);
done:
  free(vector);
  free(model);
  return path;
}

int main(int argc, char **argv) {
  if (argc != 4 && argc != 5) {
    fprintf(stderr, "usage: din-tts <libsherpa-onnx-c-api.so> <model folder> <threads> [recording.wav]\n");
    return 2;
  }
  void *lib = dlopen(argv[1], RTLD_NOW);
  if (!lib) {
    fprintf(stderr, "din-tts: %s\n", dlerror());
    return 1;
  }
  create_fn create = (create_fn)dlsym(lib, "SherpaOnnxCreateOfflineTts");
  generate_fn generate = (generate_fn)dlsym(lib, "SherpaOnnxOfflineTtsGenerateWithConfig");
  destroy_audio_fn destroy_audio = (destroy_audio_fn)dlsym(lib, "SherpaOnnxDestroyOfflineTtsGeneratedAudio");
  rate_fn sample_rate = (rate_fn)dlsym(lib, "SherpaOnnxOfflineTtsSampleRate");
  read_wave_fn read_wave = (read_wave_fn)dlsym(lib, "SherpaOnnxReadWave");
  if (!create || !generate || !destroy_audio || !sample_rate || !read_wave) {
    fprintf(stderr, "din-tts: sherpa-onnx's library lacks the TTS API\n");
    return 1;
  }

  const char *dir = argv[2];
  SherpaOnnxOfflineTtsConfig config;
  memset(&config, 0, sizeof config);
  SherpaOnnxGenerationConfig how;
  memset(&how, 0, sizeof how);
  how.silence_scale = 0.2f;
  if (argc == 5) {
    const SherpaOnnxWave *recording = read_wave(argv[4]);
    if (!recording || recording->num_samples <= 0) {
      fprintf(stderr, "din-tts: couldn't read the recording\n");
      return 1;
    }
    how.reference_audio = recording->samples;
    how.reference_audio_len = recording->num_samples;
    how.reference_sample_rate = recording->sample_rate;
    how.num_steps = 1;
    config.model.pocket.lm_flow = join(dir, "clone-flow");
    config.model.pocket.lm_main = join(dir, "clone-main");
    config.model.pocket.encoder = encoder_with_bos(join(dir, "clone-encoder"), join(dir, "clone-bos"));
    config.model.pocket.decoder = join(dir, "clone-decoder");
    config.model.pocket.text_conditioner = join(dir, "clone-text");
    config.model.pocket.vocab_json = join(dir, "clone-vocab");
    config.model.pocket.token_scores_json = join(dir, "clone-scores");
    if (!config.model.pocket.encoder) {
      fprintf(stderr, "din-tts: the encoder in %s isn't the one expected\n", dir);
      return 1;
    }
    // The recording is made into a voice once, not for every sentence.
    config.model.pocket.voice_embedding_cache_capacity = 1;
  } else {
    config.model.kokoro.model = join(dir, "model.onnx");
    config.model.kokoro.voices = join(dir, "voices.bin");
    config.model.kokoro.tokens = join(dir, "tokens.txt");
    config.model.kokoro.data_dir = join(dir, "espeak-ng-data");
    config.model.kokoro.lexicon = join(dir, "lexicon-us-en.txt");
    config.model.kokoro.lang = "en";
    config.model.kokoro.length_scale = 1.0f;
  }
  config.model.num_threads = atoi(argv[3]) > 0 ? atoi(argv[3]) : 2;
  config.model.provider = "cpu";
  config.max_num_sentences = 1;
  config.silence_scale = 0.2f;

  const SherpaOnnxOfflineTts *tts = create(&config);
  if (!tts) {
    fprintf(stderr, "din-tts: couldn't load the model in %s\n", dir);
    return 1;
  }
  int32_t rate = sample_rate(tts);
  fwrite("DTTS", 1, 4, stdout);
  put32(rate);
  fflush(stdout);

  char *line = NULL;
  size_t size = 0;
  ssize_t length;
  while ((length = getline(&line, &size, stdin)) > 0) {
    if (line[length - 1] == '\n') line[length - 1] = '\0';
    char *rest = line;
    long sid = strtol(rest, &rest, 10);
    float speed = strtof(rest, &rest);
    if (*rest == ' ') rest++;
    if (speed < 0.5f || speed > 2.0f) speed = 1.0f;
    how.sid = (int32_t)sid;
    how.speed = speed;
    char extra[160];
    if (argc == 5) {
      // sherpa-onnx lets a sentence whose end it misses run to 40 seconds:
      // this ends it well after the slowest it would be said (frames are 80
      // ms). A few words get a little longer to die away, as in Pocket TTS.
      size_t bytes = strlen(rest);
      int frames = (int)(bytes * 12.5 / 7) + 25;
      snprintf(extra, sizeof extra, "{\"max_reference_audio_len\": 20.0, \"seed\": 42, \"max_frames\": %d, \"frames_after_eos\": %d}", frames > 500 ? 500 : frames, bytes < 24 ? 5 : 3);
      how.extra = extra;
    }
    const SherpaOnnxGeneratedAudio *audio = *rest ? generate(tts, rest, &how, NULL, NULL) : NULL;
    if (!audio || audio->n <= 0) {
      put32(-1);
      put32(rate);
      if (audio) destroy_audio(audio);
      fflush(stdout);
      continue;
    }
    put32(audio->n);
    put32(audio->sample_rate);
    int16_t *pcm = malloc(sizeof(int16_t) * (size_t)audio->n);
    for (int32_t i = 0; i < audio->n; i++) {
      float s = audio->samples[i];
      s = s > 1.0f ? 1.0f : s < -1.0f ? -1.0f : s;
      int16_t v = (int16_t)(s * 32767.0f);
      unsigned char *b = (unsigned char *)&pcm[i];
      b[0] = v & 0xff;
      b[1] = (v >> 8) & 0xff;
    }
    fwrite(pcm, sizeof(int16_t), (size_t)audio->n, stdout);
    free(pcm);
    destroy_audio(audio);
    fflush(stdout);
  }
  free(line);
  return 0;
}
