"""A small formula evaluator for the acquisition workbook, used only by tests.

openpyxl writes formulas but does not calculate them. To prove the workbook and
the Python engine agree, the tests evaluate the workbook's own formula text
with this evaluator. It supports exactly what studio/acq_model.py writes:
+ - * / ^, unary minus, parentheses, cell and range references with an optional
sheet name, and SUM, MIN, MAX, ROUNDDOWN, PMT and IRR. Anything else raises, so a new formula
shape cannot pass unchecked. Precedence follows Excel: negation binds tighter than ^
(so =-1^2 is 1) and ^ is evaluated left to right (so =2^3^2 is 64). It is a test
aid. It is not a substitute for opening the workbook in Excel.
"""
from __future__ import annotations

import io
import re

from openpyxl import load_workbook
from openpyxl.utils import range_boundaries

TOKEN = re.compile(r"\s*(?:(?P<num>\d+\.?\d*(?:[eE][-+]?\d+)?)"
                   r"|(?P<ref>(?:[A-Za-z0-9_]+!)?\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?)"
                   r"|(?P<name>[A-Z]+)(?=\()|(?P<op>[-+*/^(),]))")


class Workbook:
    def __init__(self, data: bytes):
        self.wb = load_workbook(io.BytesIO(data))
        self.cache: dict[tuple[str, str], float] = {}
        self.formula_cells = 0

    def cell(self, sheet: str, ref: str):
        key = (sheet, ref.replace("$", ""))
        if key in self.cache:
            return self.cache[key]
        v = self.wb[sheet][key[1]].value
        if isinstance(v, str) and v.startswith("="):
            v = _Parser(self, sheet, v[1:]).parse()
        self.cache[key] = v
        return v

    def value(self, sheet: str, ref: str) -> float:
        v = self.cell(sheet, ref)
        if not isinstance(v, (int, float)):
            raise ValueError(f"{sheet}!{ref} is not numeric: {v!r}")
        return float(v)

    def range(self, sheet: str, ref: str) -> list[float]:
        c1, r1, c2, r2 = range_boundaries(ref.replace("$", ""))
        out = []
        for row in self.wb[sheet].iter_rows(min_row=r1, max_row=r2, min_col=c1, max_col=c2):
            for c in row:
                v = self.cell(sheet, c.coordinate)
                if isinstance(v, (int, float)):
                    out.append(float(v))
        return out

    def is_formula(self, sheet: str, ref: str) -> bool:
        v = self.wb[sheet][ref].value
        return isinstance(v, str) and v.startswith("=")

    def find(self, sheet: str, label: str, column: str = "B") -> float:
        """The value beside the row whose column A starts with `label`."""
        for row in self.wb[sheet].iter_rows(min_col=1, max_col=1):
            c = row[0]
            if isinstance(c.value, str) and c.value.startswith(label):
                return self.value(sheet, f"{column}{c.row}")
        raise KeyError(f"{sheet}: no row labelled {label!r}")


def irr(flows: list[float]) -> float:
    def npv(rate: float) -> float:
        return sum(cf / (1 + rate) ** t for t, cf in enumerate(flows))
    lo, hi = -0.99, 10.0
    for _ in range(200):
        mid = (lo + hi) / 2
        if npv(lo) * npv(mid) <= 0:
            hi = mid
        else:
            lo = mid
    return (lo + hi) / 2


class _Parser:
    def __init__(self, wb: Workbook, sheet: str, text: str):
        self.wb, self.sheet, self.text = wb, sheet, text
        self.toks: list[tuple[str, str]] = []
        pos = 0
        while pos < len(text):
            m = TOKEN.match(text, pos)
            if not m:
                raise ValueError(f"Unsupported formula text at {text[pos:]!r} in ={text}")
            self.toks.append((m.lastgroup, m.group(m.lastgroup)))
            pos = m.end()
        self.i = 0

    def peek(self):
        return self.toks[self.i] if self.i < len(self.toks) else (None, None)

    def take(self, value: str | None = None):
        kind, v = self.peek()
        if value is not None and v != value:
            raise ValueError(f"Expected {value!r}, found {v!r} in ={self.text}")
        self.i += 1
        return kind, v

    def parse(self):
        v = self.expr()
        if self.i != len(self.toks):
            raise ValueError(f"Trailing text in ={self.text}")
        return v

    def expr(self):
        v = self.term()
        while self.peek()[1] in ("+", "-"):
            op = self.take()[1]
            r = self.term()
            v = v + r if op == "+" else v - r
        return v

    def term(self):
        v = self.power()
        while self.peek()[1] in ("*", "/"):
            op = self.take()[1]
            r = self.power()
            v = v * r if op == "*" else v / r
        return v

    def power(self):
        v = self.signed()
        while self.peek()[1] == "^":         # left to right, as Excel does
            self.take()
            v = v ** self.signed()
        return v

    def signed(self):
        if self.peek()[1] == "-":            # Excel applies negation before ^
            self.take()
            return -self.signed()
        if self.peek()[1] == "+":
            self.take()
            return self.signed()
        return self.atom()

    def split(self, ref: str) -> tuple[str, str]:
        return tuple(ref.split("!")) if "!" in ref else (self.sheet, ref)

    def atom(self):
        kind, v = self.take()
        if kind == "num":
            return float(v)
        if kind == "ref":
            sheet, ref = self.split(v)
            if ":" in ref:
                raise ValueError(f"A range outside a function in ={self.text}")
            return self.wb.value(sheet, ref)
        if v == "(":
            out = self.expr()
            self.take(")")
            return out
        if kind == "name":
            return self.call(v)
        raise ValueError(f"Unexpected {v!r} in ={self.text}")

    def args(self) -> list:
        self.take("(")
        out = []
        while True:
            kind, v = self.peek()
            if kind == "ref" and ":" in v:
                self.take()
                out.append(self.wb.range(*self.split(v)))
            else:
                out.append(self.expr())
            if self.peek()[1] == ",":
                self.take()
                continue
            self.take(")")
            return out

    def call(self, name: str):
        a = self.args()
        flat = [x for v in a for x in (v if isinstance(v, list) else [v])]
        if name == "SUM":
            return sum(flat)
        if name == "MIN":
            return min(flat)
        if name == "MAX":
            return max(flat)
        if name == "ROUNDDOWN":
            import math
            x, places = a
            return math.trunc(x * 10 ** places) / 10 ** places
        if name == "PMT":
            rate, nper, pv = a
            return -(pv * rate) / (1 - (1 + rate) ** -nper)
        if name == "IRR":
            return irr(flat)
        raise ValueError(f"Unsupported function {name} in ={self.text}")
