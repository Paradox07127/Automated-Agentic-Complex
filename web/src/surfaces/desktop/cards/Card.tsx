// A card's rank in words, for the places that name a card without the card art.
const RANK = ['', 'A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

export const rankText = (rank: number) => RANK[rank] ?? String(rank);
