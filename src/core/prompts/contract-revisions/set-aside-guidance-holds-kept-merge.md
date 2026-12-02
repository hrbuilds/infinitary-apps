# Set-aside guidance holds a kept merge until the first mate puts it back on the lane

INF-8041 builds part 2 of the captain's approved plan for pictures and files in the Crewmate tab.
Its review asked what a kept merge approval does when the captain's marked guidance cannot reach its crewmate after every attempt, and the captain chose to hold the approvals while the first mate recovers the message, rather than ending them.

What the first mate is now told:

- The `guidance-set-aside` wake, when the set-aside guidance carried the captain's words under their kept merge approval, adds one sentence: that merge waits until the task's crewmate reads them, and the first mate's next `steer_crewmate` message to the task puts back on its lane, ahead of that message, those its computer can take by the time it goes, so it sends one once the task can take messages, and never sends those words itself.

- When some of those words, pictures included, are longer alone than one order to a computer that runs work can carry, the same wake adds that the first mate's message leaves them set aside while the task runs on such a computer, and that it can `move_task` the task to this computer, whose orders have no such limit, before that message or tell the captain their kept merge waits on words such a computer cannot take.

- When they were too long only with what their order carried beside them, such as pending answers listed beside them or the summary rule, or with the way that computer's link frames the order, the wake instead says the first mate's message puts back only those the order that would carry them then can take, as a steer into a turn running there carries the words alone, a prompt fits once less rides beside them, and that computer's link frames the order shorter once it speaks a shorter spelling or this app starts again and counts its orders from one, and leaves the rest set aside until a later message finds an order that fits; it can `move_task` the task to this computer if they must go sooner. The wake may be read after that changed, so it names the condition rather than the fit when it was queued.

- A row put back that its computer's link refuses again as too long is set aside at once, without the rest of a new ladder, and the wake then says how many attempts those words made since they went back: 1 when that refusal was the first, more when another failure came before it, rather than the 3 an ordinary set-aside takes; when the rows set aside together made different numbers of attempts, the wake names no count.

- The mark words carried before they went back under a new one, or before a waiting message took a new mark behind rows put back, is never named to the crewmate as one to declare, and `check_change captainGuidance` refuses it, whichever mark was declared before, saying those words now go under a newer mark, which the crewmate declares once it has read them.

- The kept-merge wait line for set-aside guidance (`keptNote`) and the merge answer's hold (`KeptApproval.guardOf`) read the current fit of the order that would carry the words now, framed as the task's computer's link would frame it, and say which of the two cases holds, with the same ways on: a steer into a running turn, a prompt with less beside them, a link that speaks a shorter spelling or this app's restart, which counts its orders from one again, or a move. Words too long for any frame are those whose steer passes the frame even in the shortest spelling a link may speak.

Before, the host ended the approval in front and every queued approval, so the captain had to approve again.
Now the approval stands and each set-aside row holds its merge, whatever later mark is declared, until the first mate's next message to the task puts that row back on the lane under a new mark, which holds the merge until the crewmate reads and declares it.
The first mate's own words never count as the captain's: only the original rows carry them.

Each rule this revision adds names its one home:

- That the next message puts the set-aside words back, and that the first mate never sends them itself: the `guidance-set-aside` wake.
- That words too long for the task's computer stay set aside until they fit, and the two ways on: the `guidance-set-aside` wake, repeated in the kept-merge wait line and the merge answer's hold while they hold that merge.

Apart from the attempt count of a set-aside after a put-back, no served sentence is removed or altered, and the fixed context does not grow: these sentences ride only that wake, that wait line and that hold, and only while such words are set aside.
