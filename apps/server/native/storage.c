#include <node_api.h>
#include <uv.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/file.h>
#include <unistd.h>

static napi_value system_error(napi_env env, int error) {
  int code = uv_translate_sys_error(error);
  napi_throw_error(env, uv_err_name(code), uv_strerror(code));
  return NULL;
}

static int arguments(napi_env env, napi_callback_info info, size_t count, napi_value *argv, int *fd) {
  size_t actual = count;
  if (napi_get_cb_info(env, info, &actual, argv, NULL, NULL) == napi_ok &&
      actual == count && napi_get_value_int32(env, argv[0], fd) == napi_ok && *fd >= 0) return 1;
  napi_throw_type_error(env, NULL, "Invalid storage arguments");
  return 0;
}

static int component(napi_env env, napi_value value, char *name, size_t capacity) {
  size_t length;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) == napi_ok &&
      length > 0 && length < capacity &&
      napi_get_value_string_utf8(env, value, name, capacity, NULL) == napi_ok &&
      strlen(name) == length && !strchr(name, '/') && strcmp(name, ".") && strcmp(name, "..")) return 1;
  napi_throw_type_error(env, NULL, "Expected a single path component");
  return 0;
}

static napi_value open_at(napi_env env, napi_callback_info info) {
  napi_value argv[4], result;
  int directory, flags, mode;
  char name[256];
  if (!arguments(env, info, 4, argv, &directory) || !component(env, argv[1], name, sizeof(name))) return NULL;
  if (napi_get_value_int32(env, argv[2], &flags) != napi_ok || napi_get_value_int32(env, argv[3], &mode) != napi_ok) {
    napi_throw_type_error(env, NULL, "Expected numeric open flags and mode");
    return NULL;
  }
  int fd = openat(directory, name, flags | O_NOFOLLOW | O_CLOEXEC, mode);
  if (fd < 0) return system_error(env, errno);
  if (napi_create_int32(env, fd, &result) != napi_ok) {
    close(fd);
    return NULL;
  }
  return result;
}

static napi_value unlink_at(napi_env env, napi_callback_info info) {
  napi_value argv[2], result;
  int directory;
  char name[256];
  if (!arguments(env, info, 2, argv, &directory) || !component(env, argv[1], name, sizeof(name))) return NULL;
  if (unlinkat(directory, name, 0) < 0) return system_error(env, errno);
  napi_get_undefined(env, &result);
  return result;
}

static napi_value list_at(napi_env env, napi_callback_info info) {
  napi_value argv[1], result, name;
  int directory;
  if (!arguments(env, info, 1, argv, &directory)) return NULL;
  if (napi_create_array(env, &result) != napi_ok) return NULL;
  int fd = openat(directory, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (fd < 0) return system_error(env, errno);
  DIR *stream = fdopendir(fd);
  if (!stream) {
    int error = errno;
    close(fd);
    return system_error(env, error);
  }
  uint32_t index = 0;
  for (;;) {
    errno = 0;
    struct dirent *entry = readdir(stream);
    if (!entry) {
      int error = errno;
      closedir(stream);
      return error ? system_error(env, error) : result;
    }
    if (napi_create_string_utf8(env, entry->d_name, NAPI_AUTO_LENGTH, &name) != napi_ok ||
        napi_set_element(env, result, index++, name) != napi_ok) {
      closedir(stream);
      return NULL;
    }
  }
}

static napi_value lock_file(napi_env env, napi_callback_info info) {
  napi_value argv[1], result;
  int fd;
  if (!arguments(env, info, 1, argv, &fd)) return NULL;
  if (flock(fd, LOCK_EX | LOCK_NB) < 0) return system_error(env, errno);
  napi_get_undefined(env, &result);
  return result;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor operations[] = {
    { "openAt", NULL, open_at, NULL, NULL, NULL, napi_default, NULL },
    { "unlinkAt", NULL, unlink_at, NULL, NULL, NULL, napi_default, NULL },
    { "listAt", NULL, list_at, NULL, NULL, NULL, napi_default, NULL },
    { "lockFile", NULL, lock_file, NULL, NULL, NULL, napi_default, NULL }
  };
  if (napi_define_properties(env, exports, sizeof(operations) / sizeof(*operations), operations) != napi_ok) return NULL;
  return exports;
}
