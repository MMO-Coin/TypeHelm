"""Adapt the two pinned MIT-licensed Rootbit runners in the scratch tree."""
from pathlib import Path


def replace(source, old, new):
    if source.count(old) != 1:
        raise ValueError(f"unexpected upstream source near {old}")
    return source.replace(old, new)


def adapt(root: Path):
    finance = root / "suite/harness/src/bin"
    code = (finance / "decisions.rs").read_text()
    code = replace(code, "rootbit rattle c rust anchor pinocchio quasar typesol lean assembly sated",
                   "rootbit typehelm lean rattlec")
    code = replace(code, '"quasar" | "typesol"', '"typehelm"')
    code = replace(code, '        assert_eq!(std::env::args().nth(2).as_deref(), Some("rootbit"));',
                   '        assert!(std::env::args().nth(2).is_some());')
    code = replace(code, 'if full { "full.csv" }', 'if reject { "bad.csv" } else if full { "full.csv" }')
    start = code.index("            let mut n:")
    end = code.index("            vm.set_account", start)
    code = code[:start] + '''
            let n: Vec<u64> = line.split(',').map(|s| s.parse().unwrap()).collect();
            assert_eq!(n.len(), if reject { 11 } else { 17 });
''' + code[end:]
    code = replace(code, 'assert!(format!("{:?}", err.err).contains("Custom("), "{err:?}");',
                   '''
                use solana_transaction_error::TransactionError::InstructionError;
                use solana_instruction_error::InstructionError::{ArithmeticOverflow, Custom, ProgramFailedToComplete};
                let category = match err.err {
                    InstructionError(0, ArithmeticOverflow) => "arithmetic-overflow".into(),
                    InstructionError(0, Custom(c)) => format!("custom-{c}"),
                    InstructionError(0, ProgramFailedToComplete) if imp == "rattlec" &&
                        err.meta.logs.iter().any(|s| s.contains("overflow") || s.contains("divide by zero")
                            || s.contains("divisor of zero")) => "checked-arithmetic".into(),
                    _ => panic!("{imp} {line} {err:?}"),
                };
                println!("{imp},{category},{},{},{},{}", n[1], n[0], err.meta.compute_units_consumed, bytes.len());''')
    (finance / "phase12.rs").write_text(code)

    signed = root / "defi/harness/examples"
    code = (signed / "integrated.rs").read_text()
    code = replace(code, '"wrong_mint",', '"wrong_mint", "wrong_owner",')
    code = replace(code, 'account(pid, state)', 'account(if case == "wrong_owner" { token } else { pid }, state)')
    code = replace(code, 'let err = result.unwrap_err();', '''
                        let err = result.expect_err(&format!("{imp} {g} accepted {case}"));
                        use solana_transaction_error::TransactionError::InstructionError;
                        assert!(matches!(&err.err, InstructionError(0, _)), "{err:?}");
                        let InstructionError(_, reason) = &err.err else { unreachable!() };
                        let category = format!("{reason:?}");
                        assert!((case == "second" && category == "UnbalancedInstruction") || category.starts_with("Custom(") || matches!(category.as_str(),
                            "MissingRequiredSignature" | "InvalidAccountData" | "InvalidArgument" |
                            "InvalidAccountOwner" | "IllegalOwner" | "IncorrectProgramId" |
                            "ArithmeticOverflow" | "InsufficientFunds"), "{imp} {g} {case} {err:?}");
                        eprintln!("{g},{seed},{case},{category},{}", err.meta.compute_units_consumed);''')
    code = replace(code, 'assert_eq!(number(&vm, s, 40), next);', '''
                    let mut expected = before;
                    for (idx, value) in [next, x+n, 20000-n, y-q, 50+q].into_iter().enumerate() {
                        let start = if idx == 0 { 40 } else { 64 };
                        expected[idx].data[start..start+8].copy_from_slice(&value.to_le_bytes());
                    }
                    assert_eq!(keys.map(|k| vm.get_account(&k).unwrap()), expected);
                    assert_eq!(number(&vm, s, 40), next);''')
    (signed / "settlement12.rs").write_text(code)
