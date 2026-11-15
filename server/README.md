# server

HTTP and live events. Thin: it reads the request, calls `core/`, and sends back the
result or the error. No logic of its own beyond that. How it fits together: the
"Server, page shell and os doors" section of docs/STRUCTURE.md.
