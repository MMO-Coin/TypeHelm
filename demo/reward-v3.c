/* The generated program includes typesol_rt.h, which declares these two calls
 * without v3 bindings. IDs are solana-define-syscall 5.1.0 sys_hash(name). */
#include "reward.c"

uint64_t sol_curve_validate_point(uint64_t curve, const uint8_t *point, uint8_t *result) {
  typedef uint64_t (*ValidatePoint)(uint64_t, const uint8_t *, uint8_t *);
  return ((ValidatePoint)2854619082U)(curve, point, result);
}

uint64_t sol_get_rent_sysvar(void *rent) {
  typedef uint64_t (*GetRent)(void *);
  return ((GetRent)3211888886U)(rent);
}
