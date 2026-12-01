# Set-aside guidance holds a kept merge until the first mate sends it again

INF-8041 builds part 2 of the captain's approved plan for pictures and files in the Crewmate tab.
Its review asked what a kept merge approval does when the captain's marked guidance cannot reach its crewmate after every attempt, and the captain chose to hold the approvals while the first mate recovers the message, rather than ending them.

What the first mate is now told:

- The `guidance-set-aside` wake, when the set-aside guidance carried the captain's words under their kept merge approval, adds one sentence: that merge waits, and the first mate's next `steer_crewmate` message to the task is taken as carrying those words again, so it sends them first, once the task can take it.

Before, the host ended the approval in front and every queued approval, so the captain had to approve again.
Now the approval stands and its merge waits on the newest unread mark until the crewmate declares the mark of the first mate's next message to the task; a declaration of any other later mark leaves the hold in place.

Each rule this revision adds names its one home:

- Sending the set-aside words first, and that the next message counts as carrying them: the `guidance-set-aside` wake.

No served sentence is removed or altered, and the fixed context does not grow: the sentence rides only that wake.
