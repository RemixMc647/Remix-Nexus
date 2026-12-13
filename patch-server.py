# Adds the caller's avatar to the call push so the lock screen can show it.
import sys
p = sys.argv[1] if len(sys.argv) > 1 else 'server.js'
s = open(p, encoding='utf-8').read()
n = 0
pairs = [
 ("function sendCallPush(userId, { callId, callerName, callType, room, kind, fromUserId }) {",
  "function sendCallPush(userId, { callId, callerName, callType, room, kind, fromUserId, callerAvatar }) {"),
 ("room: room || '', kind: kind || 'dm', fromUserId: fromUserId || ''",
  "room: room || '', kind: kind || 'dm', fromUserId: fromUserId || '',\n    callerAvatar: (callerAvatar && String(callerAvatar).length < 800) ? String(callerAvatar) : ''"),
 ("callId, callerName: socket.username, callType, kind: 'dm', fromUserId: String(socket.userId)\n    });",
  "callId, callerName: socket.username, callType, kind: 'dm', fromUserId: String(socket.userId), callerAvatar: socket.avatar\n    });"),
]
for a, b in pairs:
    if a in s and b not in s:
        s = s.replace(a, b, 1); n += 1
open(p, 'w', encoding='utf-8').write(s)
print('patched', n, 'of', len(pairs))
