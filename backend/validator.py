"""Python (AST + autopep8) ve JavaScript Sözdizimi Doğrulama Modülü."""

from __future__ import annotations

import ast
from dataclasses import dataclass
from typing import Optional

try:
    import autopep8  # type: ignore
    _HAS_AUTOPEP8 = True
except ImportError:
    _HAS_AUTOPEP8 = False


@dataclass
class ValidationResult:
    is_valid: bool
    formatted_code: str
    error: Optional[str] = None


def validate_python(code: str) -> ValidationResult:
    """Üretilen Python kodunu ast.parse ile doğrular ve autopep8 ile formatlar."""
    stripped = code.strip()
    if not stripped:
        return ValidationResult(False, code, "Boş kod")

    test_source = stripped
    lines = stripped.splitlines()
    if lines[-1].rstrip().endswith(":"):
        indent = len(lines[-1]) - len(lines[-1].lstrip())
        test_source = stripped + "\n" + (" " * (indent + 4)) + "pass"

    first_kw = lines[0].lstrip().split()[0] if lines[0].strip() else ""
    if first_kw.startswith(("elif", "else:")):
        test_source = "if True:\n    pass\n" + test_source
    elif first_kw.startswith(("except", "finally:")):
        test_source = "try:\n    pass\n" + test_source

    try:
        ast.parse(test_source)
    except SyntaxError as exc:
        return ValidationResult(False, code, f"Python SyntaxError (satır {exc.lineno}): {exc.msg}")

    formatted = code.rstrip()
    if _HAS_AUTOPEP8:
        try:
            # Mevcut başlangıç girintisini koru
            leading_spaces = len(code) - len(code.lstrip(" "))
            if leading_spaces == 0:
                formatted = autopep8.fix_code(code).rstrip("\n")
        except Exception:
            pass

    return ValidationResult(True, formatted)


def validate_javascript(code: str) -> ValidationResult:
    """Üretilen JavaScript kodunun parantez ve tırnak dengesini doğrular."""
    stripped = code.strip()
    if not stripped:
        return ValidationResult(False, code, "Boş kod")

    test_source = stripped
    if test_source.startswith("}"):
        test_source = "{\n" + test_source
    if test_source.endswith("{"):
        test_source = test_source + "\n}"

    stack: list[str] = []
    pairs = {")": "(", "]": "[", "}": "{"}
    in_quote: Optional[str] = None
    escaped = False

    for ch in test_source:
        if in_quote:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            continue
        if ch in ('"', "'", "`"):
            in_quote = ch
        elif ch in "([{":
            stack.append(ch)
        elif ch in ")]}":
            if not stack or stack[-1] != pairs[ch]:
                return ValidationResult(False, code, f"Dengesiz parantez: '{ch}'")
            stack.pop()

    if in_quote is not None:
        return ValidationResult(False, code, "Kapanmamış metin tırnağı")
    if stack:
        return ValidationResult(False, code, f"Kapanmamış parantez: {stack}")

    return ValidationResult(True, code.rstrip())


def validate_code(code: str, language: str = "python") -> ValidationResult:
    lang = language.lower().strip()
    if lang == "python":
        return validate_python(code)
    if lang in ("javascript", "js", "typescript"):
        return validate_javascript(code)
    # HTML, CSS, C, C++, Java vb. diller için boşluk kontrolü
    stripped = code.strip()
    if not stripped:
        return ValidationResult(False, code, "Boş kod")
    return ValidationResult(True, code.rstrip())
