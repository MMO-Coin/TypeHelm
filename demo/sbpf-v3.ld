/* SBPFv3 uses distinct read-only and executable regions. See Anza's
   solana-tools-v1.56 target specification in compiler/rustc_target/src/spec/base/sbf_base.rs. */
PHDRS {
  constants PT_LOAD FLAGS(4);
  code PT_LOAD FLAGS(1);
}
SECTIONS {
  .rodata 0 : SUBALIGN(8) {
    BYTE(0)
    *(.rodata* .data.rel.ro*)
    . = ALIGN(8);
  } :constants
  .text 0x100000000 : { *(.text*) } :code
  /DISCARD/ : { *(.comment* .eh_frame* .gnu.hash .hash .dynamic .dynsym .dynstr) }
}
