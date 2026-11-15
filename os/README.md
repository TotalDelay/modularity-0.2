# os

One door per operating-system thing: open a window, run a command, notify, clipboard.
Each door is one small module with the same exported functions on every system;
the Linux version comes first, Windows next. Nothing outside `os/` calls system
commands directly.
