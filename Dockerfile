# WHY: Argon2 hashes passwords and sharp resizes slip photos. Both borrow threads from
# libuv's pool. The default size is 4, so a login and an upload wait on the same four
# threads and the event loop stalls. 8 leaves room for both without giving every core
# to photo work.
FROM node:26-bookworm
ENV UV_THREADPOOL_SIZE=8
WORKDIR /workspace
CMD ["npm", "run", "start", "-w", "@fsms/api"]
