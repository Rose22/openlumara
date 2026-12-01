#!/bin/sh
echo "WARNING: root is not available on this system. Passing through to run without sudo - use without sudo next time." >&2
while [ "$#" -gt 0 ]; do
  case "$1" in
    -u|-g|-C|-D|-R|-p|--user|--group|--chdir|--other-user|--prompt) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
if [ "$#" -eq 0 ]; then
  echo "sudo: nothing to run (no command given after options)" >&2
  exit 1
fi
exec "$@"
