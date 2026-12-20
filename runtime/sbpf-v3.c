/* Clang includes the generated program before this file. The SDK supplies the
 * other static calls through SOL_SBPFV3. IDs below are the values returned by
 * solana-define-syscall 5.1.0 sys_hash for the exact function names. */
uint64_t sol_curve_validate_point(uint64_t curve, const uint8_t *point, uint8_t *result) {
  typedef uint64_t (*ValidatePoint)(uint64_t, const uint8_t *, uint8_t *);
  return ((ValidatePoint)2854619082U)(curve, point, result);
}

#define TS_SYSVAR(name, id)                       \
  uint64_t name(void *out) {                      \
    return ((uint64_t (*)(void *))(id))(out);     \
  }

TS_SYSVAR(sol_get_rent_sysvar, 3211888886U)
TS_SYSVAR(sol_get_clock_sysvar, 3580583913U)
TS_SYSVAR(sol_get_epoch_schedule_sysvar, 597858913U)
TS_SYSVAR(sol_get_last_restart_slot, 411697201U)
TS_SYSVAR(sol_get_epoch_rewards_sysvar, 4256836411U)

uint64_t sol_get_stack_height(void) {
  return ((uint64_t (*)(void))2236820884U)();
}

uint64_t sol_get_processed_sibling_instruction(uint64_t index, TsSiblingMeta *meta, SolPubkey *program, uint8_t *data, uint8_t *accounts) {
  typedef uint64_t (*Sibling)(uint64_t, TsSiblingMeta *, SolPubkey *, uint8_t *, uint8_t *);
  return ((Sibling)2914578376U)(index, meta, program, data, accounts);
}

void sol_memmove_(void *dst, const void *src, uint64_t len) {
  ((void (*)(void *, const void *, uint64_t))1128493560U)(dst, src, len);
}

void sol_memcpy_(void *dst, const void *src, uint64_t len) {
  ((void (*)(void *, const void *, uint64_t))1904002211U)(dst, src, len);
}

void sol_memset_(void *dst, uint8_t value, uint64_t len) {
  ((void (*)(void *, uint8_t, uint64_t))930151202U)(dst, value, len);
}

void abort(void) {
  ((void (*)(void))3069975057U)();
  __builtin_unreachable();
}
