# Use one installation plan for every setup path

The interactive wizard, non-interactive CLI, and setup skill all use the same operations to discover, preview, validate, and apply changes. A common plan takes more work up front but keeps permissions and configuration consistent across entry points. Recording ownership and previous settings separately from dependency versions lets an interrupted setup resume and helps removal preserve later user edits.
