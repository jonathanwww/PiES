# Paste under Python → Script after solving a worksheet.
# Results.rows and Results.columns expose the most recent solve.

print("Columns:", Results.columns)
for row in Results.rows:
    print(row)

# The current worksheet model is also available:
print("Variables:", list(EqSys.variables))
print("Parameters:", list(EqSys.parameters))
