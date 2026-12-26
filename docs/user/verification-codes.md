# Verification codes

On a machine that runs T3 Code (such as a server or home PC), **Require verification code** makes chosen devices enter a 6-digit code from an authenticator app each time before they can use that machine. Each machine has its own switch and its own code. Any standard authenticator app works.

## Turn it on

1. On that machine itself, open the T3 Code desktop app and go to **Settings → Sharing & access**.
2. Turn on **Require verification code**, choose which devices need a code, and click **Continue**.
3. Scan the QR code with an authenticator app on your phone (or enter the key shown below it) and enter a 6-digit code to finish.

Keep the authenticator app on your phone, not on a computer you want to lock. This setting can only be changed on that machine; other devices see **"To change this, open T3 Code on …"**.

## "No code needed" or "Code required"

- **No code needed**: Choose this for phones and computers only you use. The T3 Code mobile app and linked environments (agents on another machine) cannot enter a code, so they need **No code needed**.
- **Code required**: Choose this for computers other people can reach, such as a work PC.

While codes are required, a new T3 Connect device also has to be approved before it can enter one.

New devices need a code unless you say otherwise. You are asked when creating a pairing link or approving a T3 Connect device on that machine.

## When it locks

A **Code required** device locks when Windows locks or sleeps, when T3 Code closes, when it loses its connection and is not back in time, or 8 hours after unlocking. Minimizing the window does not lock it. Tasks already running on the machine continue while the device is locked.

A device has 2 minutes to come back after it loses its connection. To give it 1, 5, or 10 minutes instead, open **Settings → Sharing & access** on the machine that requires codes and change **Time to reconnect**. A shorter time counts from the next lost connection, a longer one after the device is unlocked again. Turning **Require verification code** off resets it to 2 minutes.

An ordinary browser locks when you close its last T3 Code tab. If it opened the machine’s own address, it also locks as soon as its connection is lost.

## On a computer that has to enter codes

Before the first unlock, T3 Code asks you to choose **Erase and continue**. From then on, the desktop app keeps nothing of your conversations on that computer's disk:

- Unsent drafts are lost each time Windows locks or sleeps.
- Websites opened in the built-in preview browser need a new sign-in after each lock (sign-ins saved before you switched stay on disk).
- Screenshots and recordings from the preview browser are deleted when it locks or quits; save a copy elsewhere to keep one. Files you downloaded stay.
- System notifications only say **"A thread needs your attention"**.
- A computer that was paired by an older version of T3 Code has to be paired once more: choose **Pair again**, then create a pairing link with **Code required** on the other machine.

If T3 Code can't erase what it saved before, it says so where you enter the code and tries again each time the computer locks or sleeps, and when T3 Code starts.

An ordinary web browser does not erase its storage and can briefly show saved content before it is refused, so use the T3 Code desktop app on a shared or work computer.

## Wrong codes

- After **5 wrong codes in 15 minutes**, that device has to wait before trying again.
- After **50 wrong codes in 30 days**, unlocking is turned off for that device until you open T3 Code on the machine and choose **Allow unlocking again**.

Other devices are not affected.

## New or lost phone

On the machine itself, go to **Settings → Sharing & access** and choose **Set up again**. Old codes stop working right away and any unlocked devices lock.

## Limits

Whoever controls a work computer can still capture its screen, record keystrokes, or read its memory while it is unlocked. Locking also does not stop agent work that was already started, and a forwarded port or copied file link that was already open can keep working for as long as **Time to reconnect** allows.

## Coming from the old office mode

The `T3CODE_OFFICE_*` environment variables no longer do anything. Remove them, turn on **Require verification code** in **Settings → Sharing & access**, and revoke any connections whose name starts with `T3 Code · ` under **Authorized clients**.
