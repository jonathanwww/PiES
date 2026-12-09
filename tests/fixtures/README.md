# Stable regression fixtures

These three worksheets are deliberate test inputs copied from `examples/` at commit `bba55df712b158df36e0cc14ca54da0056a48365`. The solver tests assert their known numerical solutions.

Interactive worksheets in `examples/` remain freely editable and are not test inputs. Update these fixtures only when deliberately changing the regression cases and their expected results.

`script-introspection.py` exercises the current `EqSys` and `Results` scripting API. It was the sample script shipped with the removed Qt application and is retained here solely as a compatibility regression input; it has no Qt imports.
