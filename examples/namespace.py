# Paste under Python → Namespace and click Apply namespace.
# Functions become available to PiES equations after execution.

def pressure_drop(flow, resistance):
    return resistance * flow**2

# For example, a worksheet can contain:
# resistance := 2
# pressure_drop(flow, resistance) = 18
